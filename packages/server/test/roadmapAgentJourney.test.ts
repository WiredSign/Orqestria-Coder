import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { ReuseReport } from '../src/workflow/reuse.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
let dir:string,rt:Runtime;
afterEach(async()=>{if(rt){await rt.orchestrator.waitForIdle();await rt.roadmapVerifier.idle();rt.close();}if(dir)cleanup(dir)});
it('classifies direct task before writes, reviews a removal, and archives it only after real merge',async()=>{
 dir=scratchDir();let itemId='';let sawClassification=false,sawReview=false;
 const backend=new ScriptedBackend({script:async req=>{
  if(req.prompt.includes('REUSE DECISION REQUIRED')){
   expect(req.mode).toBe('read_only');
   const report:ReuseReport=JSON.parse(req.prompt.split('\n').find(line=>line.startsWith('{"available"'))!);
   return {answer:JSON.stringify({mode:'extend',reason:'Remove the existing notes implementation as requested.',candidates:report.candidates.map(c=>({id:c.id,action:'extend',reason:'The existing notes feature is the removal target.'}))})};
  }
  if(req.prompt.includes('Classify this authorized work item')){expect(req.mode).toBe('read_only');sawClassification=true;return {answer:JSON.stringify({kind:'existing',itemIds:[itemId]})};}
  if(req.role==='reviewer'){
   if(req.phase==='implementation'){expect(req.prompt).toContain('ROADMAP CHANGE SET');expect(req.prompt).toContain('Feature removed');sawReview=true;}
   return {answer:JSON.stringify({verdict:'approved',summary:'Removal matches task and plan',findings:[]})};
  }
  if(req.mode==='workspace_write'){
   if(req.phase==='implementation'){
    expect(sawClassification).toBe(true);rmSync(join(req.cwd,'notes.ts'));
    const version=rt.roadmap.plan(rt.projects.list()[0]!.id).version;
    return {answer:'Removed notes.\n```orqestria-roadmap-changes\n'+JSON.stringify({requestId:'remove-notes',expectedVersion:version,changes:[{op:'archive',itemId,reason:'Feature removed',sourcePaths:['notes.ts']}]})+'\n```'};
   }
   writeFileSync(join(req.cwd,'documentation.md'),'Notes were removed.\n');
   const version=rt.roadmap.plan(rt.projects.list()[0]!.id).version;
   return {answer:'Documentation updated.\n```orqestria-roadmap-changes\n'+JSON.stringify({requestId:'document-removal',expectedVersion:version,changes:[{op:'archive',itemId,reason:'Feature removed',sourcePaths:['notes.ts']}]})+'\n```'};
  }
  return {answer:'# Scope\nRemove only the obsolete notes capability.'};
 }});
 rt=makeRuntime(dir,{}, {backend});const repo=await makeRepo(dir);
 writeFileSync(join(repo,'notes.ts'),'export const saveNote=()=>true;\n');await git(repo,['add','notes.ts']);await git(repo,['commit','-m','Notes feature']);
 const project=await rt.projects.register({repoPath:repo,settings:{testCommand:[process.execPath,'-e','process.exit(0)']}},'person');
 for(const [name,role,provider] of [['Leo','Lead developer','claude-code'],['Maya','Code reviewer','codex'],['Nova','QA reviewer','antigravity']] as const)rt.agents.create({name,role,provider},'person');
 itemId=rt.roadmap.createItem({projectId:project.id,parentId:null,title:'Notes',committed:true},'person').id;
 const task=rt.workItems.create({projectId:project.id,type:'subtask',title:'Remove notes',description:'Delete notes.ts and retire the obsolete Notes capability.',acceptance:['notes.ts is removed']},'person');
 await rt.orchestrator.start(task.id,'person');await rt.orchestrator.waitForIdle();
 const run=rt.orchestrator.latestRun(task.id)!;
 expect(run.state,run.blockedReason??'').toBe('completed');expect(sawReview).toBe(true);
 expect(rt.roadmapClassification.requireClassified(task.id).itemIds).toEqual([itemId]);
 expect(rt.roadmap.items(project.id)).toHaveLength(1);expect(existsSync(join(repo,'notes.ts'))).toBe(true);
 const integrated=await rt.integration.integrate(task.id,'person');expect(integrated.state).toBe('completed');
 expect(existsSync(join(repo,'notes.ts'))).toBe(false);expect(rt.roadmap.items(project.id)).toHaveLength(0);
 expect(rt.roadmapMaintenance.status(task.id,run.id)?.state).toBe('applied');
},60000);
it('does not permit an implementation write when the classification response is missing',async()=>{
 dir=scratchDir();const backend=new ScriptedBackend({script:req=>{expect(req.mode).toBe('read_only');return {answer:'I did not classify the task.'};}});
 rt=makeRuntime(dir,{}, {backend});const project=await rt.projects.register({repoPath:await makeRepo(dir)},'person');
 for(const [name,role,provider] of [['Leo','Lead developer','claude-code'],['Maya','Code reviewer','codex'],['Nova','QA reviewer','antigravity']] as const)rt.agents.create({name,role,provider},'person');
 const task=rt.workItems.create({projectId:project.id,type:'subtask',title:'Add export',description:'Implement CSV export.'},'person');
 await rt.orchestrator.start(task.id,'person',{maxExecutions:3});await rt.orchestrator.waitForIdle();
 expect(rt.orchestrator.latestRun(task.id)?.state).not.toBe('completed');expect(backend.calls.every(c=>c.mode==='read_only')).toBe(true);
 expect(rt.roadmapClassification.decision(task.id)).toBeNull();
},60000);
it('classifies even a workflow whose empty knowledge step is skipped',async()=>{
 dir=scratchDir();let classified=false;
 const backend=new ScriptedBackend({script:req=>{expect(req.mode).toBe('read_only');classified=true;return {answer:JSON.stringify({kind:'not_product',reason:'Run existing development tests without changing product behavior.'})};}});
 rt=makeRuntime(dir,{}, {backend});const project=await rt.projects.register({repoPath:await makeRepo(dir),settings:{testCommand:[process.execPath,'-e','process.exit(0)']}},'person');
 rt.agents.create({name:'Leo',role:'Lead developer',provider:'codex'},'person');
 const workflow=rt.workflows.create({fromKey:'small'},'person');
 rt.workflows.save(workflow.key,{...workflow,steps:[{type:'knowledge_review'}]},workflow.version,'person');
 const task=rt.workItems.create({projectId:project.id,type:'subtask',title:'Run tests',description:'Run the existing suite.',template:workflow.key},'person');
 await rt.orchestrator.start(task.id,'person');await rt.orchestrator.waitForIdle();
 expect(classified).toBe(true);expect(rt.roadmapClassification.requireClassified(task.id).decision.kind).toBe('not_product');
 expect(rt.orchestrator.latestRun(task.id)?.state).toBe('completed');
},60000);
it('discards a classification if the task scope changed while the classifier was running',async()=>{
 dir=scratchDir();let taskId='';
 const backend=new ScriptedBackend({script:()=>{
  rt.workItems.update(taskId,{description:'Implement a new customer-facing export instead.'},'person');
  return {answer:JSON.stringify({kind:'not_product',reason:'The old task was a documentation investigation.'})};
 }});
 rt=makeRuntime(dir,{}, {backend});const project=await rt.projects.register({repoPath:await makeRepo(dir)},'person');
 rt.agents.create({name:'Leo',role:'Lead developer',provider:'codex'},'person');
 taskId=rt.workItems.create({projectId:project.id,type:'subtask',title:'Investigate',description:'Read documentation.'},'person').id;
 await rt.orchestrator.start(taskId,'person');await rt.orchestrator.waitForIdle();
 expect(rt.roadmapClassification.decision(taskId)).toBeNull();expect(rt.orchestrator.latestRun(taskId)?.state).toBe('blocked');
 expect(backend.calls.every(c=>c.mode==='read_only')).toBe(true);
},60000);

it('accepts a persisted scoped classification without requiring duplicate JSON in the final answer',async()=>{
 dir=scratchDir();let taskId='';
 const backend=new ScriptedBackend({script:()=>{
  rt.roadmapClassification.classifyWorkItem(taskId,{kind:'not_product',reason:'Read the existing knowledge without product changes.'},'test:scoped-tool');
  return {answer:'The task is now classified.'};
 }});
 rt=makeRuntime(dir,{}, {backend});const project=await rt.projects.register({repoPath:await makeRepo(dir)},'person');
 rt.agents.create({name:'Leo',role:'Lead developer',provider:'codex'},'person');
 const workflow=rt.workflows.create({fromKey:'small'},'person');rt.workflows.save(workflow.key,{...workflow,steps:[{type:'knowledge_review'}]},workflow.version,'person');
 taskId=rt.workItems.create({projectId:project.id,type:'subtask',title:'Read knowledge',description:'Read existing development knowledge.',template:workflow.key},'person').id;
 await rt.orchestrator.start(taskId,'person');await rt.orchestrator.waitForIdle();
 expect(rt.orchestrator.latestRun(taskId)?.state).toBe('completed');expect(backend.calls).toHaveLength(1);
},60000);
it('sends back a change set that leaves a new file without a Roadmap part, and completes once it has one',async()=>{
 dir=scratchDir();let round=0;let feedback='';let shopId='';
 const backend=new ScriptedBackend({script:async req=>{
  if(req.prompt.includes('Classify this authorized work item'))return {answer:JSON.stringify({kind:'existing',itemIds:[shopId]})};
  if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',summary:'Fine',findings:[]})};
  if(req.mode==='workspace_write'&&req.phase==='implementation'){
   round++;writeFileSync(join(req.cwd,'subscriptions.ts'),"router.get('/subscriptions', list);\n");
   const version=rt.roadmap.plan(rt.projects.list()[0]!.id).version;
   if(round===1)return {answer:'Added subscriptions.\n```orqestria-roadmap-changes\n'+JSON.stringify({requestId:'r1',expectedVersion:version,changes:[],reason:'Nothing visible changed'})+'\n```'};
   feedback=req.prompt;
   return {answer:'Added subscriptions.\n```orqestria-roadmap-changes\n'+JSON.stringify({requestId:'r2',expectedVersion:version,changes:[{op:'add',key:'subs',title:'Subscriptions',description:'Monthly coffee',kind:'capability',parentId:shopId,criteria:['A customer lists their subscriptions'],sourcePaths:['subscriptions.ts']}]})+'\n```'};
  }
  return {answer:'# Scope\nAdd subscriptions.'};
 }});
 rt=makeRuntime(dir,{}, {backend});const repo=await makeRepo(dir);
 const project=await rt.projects.register({repoPath:repo,settings:{testCommand:[process.execPath,'-e','process.exit(0)']}},'person');
 for(const [name,role,provider] of [['Leo','Lead developer','claude-code'],['Maya','Code reviewer','codex']] as const)rt.agents.create({name,role,provider},'person');
 shopId=rt.roadmap.createItem({projectId:project.id,parentId:null,title:'Shop',kind:'group',committed:true},'person').id;
 const task=rt.workItems.create({projectId:project.id,type:'subtask',title:'Add subscriptions',description:'Monthly coffee subscriptions.',acceptance:['A customer lists their subscriptions']},'person');
 await rt.orchestrator.start(task.id,'person');await rt.orchestrator.waitForIdle();
 const run=rt.orchestrator.latestRun(task.id)!;
 expect(run.state,run.blockedReason??'').toBe('completed');
 expect(round).toBe(2);
 expect(feedback).toContain('subscriptions.ts belongs to no Roadmap part');
 expect(feedback).toContain('/subscriptions (in subscriptions.ts) is not named in the Roadmap');
},60000);

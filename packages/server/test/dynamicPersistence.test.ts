import {runRecord} from '../src/learning/runRecord.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase, now, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { WorkflowStore } from '../src/workflow/store.ts';
import { WorkItemStore } from '../src/workItems.ts';
import { DEFAULT_DYNAMIC_SETTINGS } from '../src/workflow/dynamic.ts';
import type { DynamicContract } from '../src/workflow/dynamicContract.ts';
let db:Db;let items:WorkItemStore;
beforeEach(()=>{
  db=openDatabase(join(import.meta.dirname,'../../../.scratch/tests',randomUUID(),'dynamic.db'));
  const events=new EventStore(db);
  const workflows=new WorkflowStore({db,events,context:()=>({agents:[],skills:[],knownModels:{},projectsWithoutTests:[],projectsWithoutAffected:[]})});
  workflows.ensureBuiltIns();items=new WorkItemStore(db,events,workflows);
  db.prepare("INSERT INTO projects (id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES ('p','fixture','/fixture','main',0,'{}','active',?,?)").run(now(),now());
});
afterEach(()=>db.close()); // Fixtures are retained until cleanup is authorized.
const create=()=>items.create({projectId:'p',type:'task',title:'save',template:'dynamic',acceptance:['reload keeps data'],acceptanceChecks:[[{kind:'test'},{kind:'review',role:'storage'}]]},'test');
const contract=(id:string):DynamicContract=>({settings:structuredClone(DEFAULT_DYNAMIC_SETTINGS),revision:0,rootItemId:id,maxExecutions:40,maxConsults:3,coordinatorAgentId:null,coordinatorRevision:0,plannedItemIds:[id],reserveLimit:0});
describe('Dynamic persistence and gates',()=>{
 it('reports unfulfilled required checks as unproven in metrics',()=>{
  const item=create();items.addEvidence(item.id,[{kind:'test',criterion:null,runId:null,by:'test',ref:'test-report'}],'test');
  expect(runRecord(db,'p').criteria.acceptance).toMatchObject({total:1,proven:0});
 });

 it('persists required checks and keeps legacy rows unplanned',()=>{
  const item=create();expect(items.get(item.id).acceptanceChecks).toEqual([[{kind:'test'},{kind:'review',role:'storage'}]]);
  expect(items.create({projectId:'p',type:'task',title:'legacy'},'test').acceptanceChecks).toBeNull();
 });
 it('rejects checks without a corresponding criterion',()=>{
  expect(()=>items.create({projectId:'p',type:'task',title:'bad',acceptance:['one'],acceptanceChecks:[null,[{kind:'test'}]]},'test')).toThrow();
 });
 it('freezes the contract once while allowing bounded state to survive reload',()=>{
  const item=create();expect(typeof items.setDynamicContract).toBe('function');
  items.setDynamicContract(item.id,contract(item.id),'test');
  expect(items.get(item.id).dynamicContract?.maxExecutions).toBe(40);
  expect(()=>items.setDynamicContract(item.id,{...contract(item.id),maxExecutions:99},'test')).toThrow();
  items.updateDynamicState(item.id,{reserveItemIds:[]},'test');
  expect(items.get(item.id).dynamicState).toEqual({reserveItemIds:[]});
  expect(()=>items.update(item.id,{acceptanceChecks:[[{kind:'test'}]]},'test')).toThrow();
 });
 it('cannot mark a Dynamic item done with only a test when independent review is required',()=>{
  const item=create();items.transition(item.id,'ready',{actor:'test'});items.transition(item.id,'running',{actor:'test'});items.transition(item.id,'validating',{actor:'test'});
  items.addEvidence(item.id,[{kind:'test',criterion:null,ref:'report',runId:null,by:'test'}],'test');
  expect(()=>items.transition(item.id,'done',{actor:'test'})).toThrow();
 });
});

import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { roadmapTaskFingerprint, ROADMAP_RUN_TOKEN_ENV, type RoadmapRunScope } from '../src/roadmap/agentMcp.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';
import type { Runtime } from '../src/runtime.ts';
import type { Agent } from '../src/agents.ts';
import { runOnce } from '../src/orchestrator/execution.ts';
let rt: Runtime, projectId: string, cwd: string, agent: Agent, scope: RoadmapRunScope;
beforeEach(async () => {
  const dir = scratchDir(); rt = makeRoadmapRuntime(dir); cwd = await makeRepo(dir);
  projectId = (await rt.projects.register({repoPath: cwd}, 'test')).id;
  agent = rt.agents.create({name:'Designer',role:'Design lead',provider:'codex'}, 'test');
  const item = rt.workItems.create({projectId,title:'Design form',type:'task'},'test');
  const run = randomUUID(), attempt = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at) VALUES (?,?,?,'task','["implementation"]','active',?,?,?)`).run(run,projectId,item.id,agent.id,stamp,stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES (?,?,'implementation',1,'executing',?,?,?)`).run(attempt,run,agent.id,stamp,stamp);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)`).run(randomUUID(),projectId,run,attempt,agent.id,`${attempt}:lead`,stamp);
  scope={mode:'workspace_write',owner:{type:'work_item',workItemId:item.id},roadmap:{runId:run,attemptId:attempt,role:'lead',taskFingerprint:roadmapTaskFingerprint(item)}};
  rt.roadmapAgent.listening(4317);
});
// Preserve fixture databases as required by repository policy.
afterEach(() => rt?.close());
const access = () => { const grant=rt.roadmapAgent.runAccess(agent,projectId,cwd,scope)!; return {grant,ctx:rt.roadmapAgent.contextFor(grant.codex.env![ROADMAP_RUN_TOKEN_ENV]!)!}; };
describe('design tools share current run authority', () => {
  it('exposes protected design tools and leaves an initial agent design pending',async () => {
    const {grant,ctx}=access();
    expect(grant.server.tools).toContain('propose_design_update');
    await rt.roadmapAgent.call(ctx,'propose_design_update',{content:'# Style\nUse clear labels.',expectedVersion:0,requestId:'design-test-1',reason:'Task design'});
    const result=await rt.roadmapAgent.call(ctx,'read_design',{});
    expect(result).toMatchObject({design:null,proposals:[{state:'pending',content:'# Style\nUse clear labels.'}]});
    await expect(rt.roadmapAgent.call(ctx,'read_design',{projectId:'other'})).rejects.toMatchObject({code:'validation_error'});
  });
  it('revokes writes after execution cancellation even with saved context',async () => {
    const {ctx}=access();
    rt.db.prepare("UPDATE runs SET state='cancelled' WHERE id=?").run(scope.roadmap!.runId);
    await expect(rt.roadmapAgent.call(ctx,'propose_design_update',{content:'# Unwanted',expectedVersion:0,requestId:'design-test-2',reason:'Task design'})).rejects.toMatchObject({code:'unauthorized'});
  });
});

it('reads the exact accepted revision pinned to this attempt and denies reviewer writes',async()=>{
  const first=rt.moodboard.saveDesign(projectId,{content:'# Original',expectedVersion:0,requestId:'old-style',reason:'Approved'},'user',true);
  rt.moodboard.saveDesign(projectId,{content:'# Later',expectedVersion:1,requestId:'new-style',reason:'Approved'},'user',true);
  rt.db.prepare('UPDATE phase_attempts SET context_refs=?,reviewer_agent_ids=? WHERE id=?').run(JSON.stringify([{documentId:first.document.id,canonicalKey:'project:design',docType:'ux',version:1,contentHash:first.revision!.contentHash}]),JSON.stringify([agent.id]),scope.roadmap!.attemptId);
  rt.db.prepare("UPDATE executions SET role='reviewer',mode='read_only' WHERE attempt_id=?").run(scope.roadmap!.attemptId);
  scope={...scope,mode:'read_only',roadmap:{...scope.roadmap!,role:'reviewer'}};
  const {ctx,grant}=access();expect(grant.server.tools).not.toContain('propose_design_update');
  const result=await rt.roadmapAgent.call(ctx,'read_design',{});
  expect(result).toMatchObject({design:{revision:{version:1,content:'# Original'}},bundle:{version:1}});
  await expect(rt.roadmapAgent.call(ctx,'propose_design_update',{content:'# Changed',expectedVersion:2,requestId:'review-write',reason:'Not allowed'})).rejects.toMatchObject({code:'forbidden'});
});
it('allows an agent to update its own candidate reference without approving it',async()=>{
  const {ctx}=access();
  const ref=await rt.roadmapAgent.call(ctx,'add_design_reference',{title:'Grid',sourceUrl:'https://example.com',requestId:'candidate1',reason:'Compare layout',expectedVersion:0}) as {id:string;version:number};
  await rt.roadmapAgent.call(ctx,'update_design_reference',{referenceId:ref.id,expectedVersion:ref.version,title:'Clear grid',requestId:'candidate2',reason:'Refine description'});
  expect(rt.moodboard.snapshot(projectId).references[0]).toMatchObject({title:'Clear grid',state:'candidate',version:2});
});
it('keeps workflow Knowledge updates on the protected design proposal path',()=>{
  const initial=rt.moodboard.saveDesign(projectId,{content:'# Original',expectedVersion:0,requestId:'workflow-style',reason:'Approved'},'user',true);
  const candidate={documentId:initial.document.id,key:'project:design',title:'Design',docType:'ux',version:1,rewritable:true,flagOnly:null,why:'Task changes layout',flags:[]};
  rt.db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify({knowledgeUpdate:{candidates:[candidate]}}),scope.roadmap!.attemptId);
  const internal=rt.orchestrator as unknown as {getAttempt:(id:string)=>unknown;applyUpdate:(...args:unknown[])=>void};
  const run=rt.orchestrator.getRun(scope.roadmap!.runId);
  internal.applyUpdate(run,internal.getAttempt(scope.roadmap!.attemptId),{id:'documentation',step:{type:'knowledge_update'}},rt.workItems.get(run.workItemId),rt.projects.get(projectId),'<<<UPDATE project:design\nWHY: Improved layout\n# Updated design\n>>>END UPDATE\n```knowledge-update\n{}\n```','Reviewed');
  const proposal=rt.moodboard.snapshot(projectId).proposals[0]!;
  expect(proposal.provenance).toMatchObject({source:'moodboard_agent',moodboardReferences:[]});
  expect(rt.moodboard.snapshot(projectId).design!.revision.version).toBe(1);
  expect(()=>rt.moodboard.decideProposal(projectId,proposal.id,'accept','user')).not.toThrow();
});
it('does not reserve an execution when the accepted design files cannot be prepared',async()=>{
  const saved=rt.moodboard.saveDesign(projectId,{content:'# Accepted',expectedVersion:0,requestId:'broken-files-style',reason:'Approved'},'user',true);
  rt.db.prepare('UPDATE phase_attempts SET context_refs=? WHERE id=?').run(JSON.stringify([{documentId:saved.document.id,canonicalKey:'project:design',version:1,docType:'ux',contentHash:saved.revision!.contentHash}]),scope.roadmap!.attemptId);
  rt.moodboard.bundle=async()=>{throw new Error('projection unavailable');};
  const internal=rt.orchestrator as unknown as {getAttempt:(id:string)=>unknown};
  const runOnceOf=runOnce as unknown as (...args:unknown[])=>Promise<unknown>;
  const run=rt.orchestrator.getRun(scope.roadmap!.runId);
  const count=()=>Number((rt.db.prepare("SELECT count(*) AS n FROM executions WHERE run_id=? AND state='running'").get(run.id) as {n:number}).n);
  const before=count();
  await expect(runOnceOf(rt.orchestrator,run,internal.getAttempt(scope.roadmap!.attemptId),{id:'implementation',kind:'change'},agent,'lead','workspace_write','projection-check','Implement design',null,null,undefined,cwd,new AbortController().signal,false)).rejects.toThrow('projection unavailable');
  expect(count()).toBe(before);expect(rt.orchestrator.getRun(run.id).executionCount).toBe(run.executionCount);
});

const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
it('shows the page of a reference an agent adds, and tells the conversation',async()=>{
  const {ctx}=access();
  const broker=rt.roadmapAgent as unknown as {d:{referencePicture:(url:string)=>Promise<unknown>}};
  broker.d.referencePicture=async url=>({bytes:PNG,name:`${new URL(url).hostname}.png`,mime:'image/png'});
  const ref=await rt.roadmapAgent.call(ctx,'add_design_reference',{title:'Ledger view',sourceUrl:'https://example.com/ledger',requestId:'pictured',reason:'Dense table',expectedVersion:0}) as {id:string;version:number;attachmentId:string};
  expect(ref).toMatchObject({version:1,attachmentId:expect.any(String)});
  const found=rt.db.prepare("SELECT payload FROM events WHERE type='design.reference_found'").all() as Array<{payload:string}>;
  expect(found.map(row=>JSON.parse(row.payload))).toMatchObject([{title:'Ledger view',sourceUrl:'https://example.com/ledger',attachmentId:ref.attachmentId}]);
});
it('fills older links once, and leaves a link that has no picture as it is',async()=>{
  const add=(title:string)=>rt.moodboard.addReference(projectId,{title,sourceUrl:`https://example.com/${title}`,requestId:title},'agent:x');
  add('works');add('fails');
  const tried:string[]=[];
  const picture=async(url:string)=>{tried.push(url);return url.endsWith('works')?{bytes:PNG,name:'p.png',mime:'image/png'}:undefined;};
  await rt.moodboard.fillPictures(projectId,picture);await rt.moodboard.fillPictures(projectId,picture);
  expect(tried).toHaveLength(2);
  expect(Object.fromEntries(rt.moodboard.snapshot(projectId).references.map(ref=>[ref.title,Boolean(ref.attachmentId)]))).toEqual({works:true,fails:false});
});

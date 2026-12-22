import {projectDecidedAnswer,recordHubDecisions,recordReviewDecision} from '../src/workflow/reviewDecisions.ts';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ScriptedBackend, type ScriptFn} from '../src/execution/backend.ts';
import type {Runtime} from '../src/runtime.ts';
import {makeRuntime,makeRepo,scratchDir} from './helpers.ts';
import {DEFAULT_DYNAMIC_SETTINGS} from '../src/workflow/dynamic.ts';
import {ownerReason} from '../src/workflow/levels.ts';
import {m} from '@orqestria/i18n';
const runtimes:Runtime[]=[];
afterEach(()=>{for(const rt of runtimes.splice(0))rt.close();});
async function setup(weight:'light'|'normal'|'heavy',custom?:ScriptFn){
 const dir=scratchDir(); const backend=new ScriptedBackend({script:custom??(req=>{
  if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',summary:'Criterion 1 verified from the saved file',findings:[],verified:[1]})};
  writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');return {answer:'Saved data and verified it.'};
 })});
 const rt=makeRuntime(dir,{}, {backend});runtimes.push(rt);
 const project=await rt.projects.register({repoPath:await makeRepo(dir),settings:{testCommand:['node','-e',"require('node:assert').match(require('node:fs').readFileSync('saved.txt','utf8'),/durable data/)"]}},'test');
 const lead=rt.agents.create({name:'Builder',role:'Developer',provider:'claude-code',preferredModel:null,fallbackModels:[]},'test');
 rt.agents.create({name:'Verifier',role:'Code reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
 const item=rt.workItems.create({projectId:project.id,type:'task',template:'dynamic',title:'Save data',description:'Save durable data in saved.txt',acceptance:['The saved file contains durable data'],acceptanceChecks:weight==='light'?[[{kind:'test'}]]:[[{kind:'test'},{kind:'review'}]],preferredLeadAgentId:lead.id,runPolicy:{weight}},'test');
 return {rt,backend,project,item};
}
describe('Dynamic execution',()=>{
 it('preserves verified criteria and changes method only on recurrence within the scheduled turns',async()=>{
  let rounds=0;
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify(rounds<3
    ? {summary:'Check metadata',verdict:'changes_requested',verified:[1],findings:[{severity:'major',cause:'code',criterion:2,location:'saved.txt',evidence:rounds===1?'Missing date':'Date is incomplete',fix:'Include day, month and year'}]}
    : {summary:'Both verified',verdict:'approved',verified:[1,2],findings:[]})};
   writeFileSync(join(req.cwd,'saved.txt'),['durable data','durable data 2026','durable data 2026-01-01'][rounds++]!);
   return {answer:'Stored.'};
  });
  rt.workItems.update(item.id,{acceptance:[...item.acceptance,'Include the date'],acceptanceChecks:[[{kind:'review'}],[{kind:'review'}]]},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const calls=backend.calls.filter(c=>c.phase==='dynamic');
  expect(calls.map(c=>c.role)).toEqual(['lead','reviewer','lead','reviewer','lead','reviewer']);
  expect(calls[0]?.prompt).not.toContain('Preserve #');
  expect(calls[2]?.prompt).toContain('Repair #2');
  expect(calls[2]?.prompt).toContain('Preserve #1');
  expect(calls[2]?.prompt).not.toContain('Change approach');
  expect(calls[4]?.prompt).toContain('Change approach');
  expect(calls[4]?.prompt).toContain('Preserve #1');
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
 });
 // The Codex branch clarified these with the lead first; the owner's 2026-12-09 decision keeps the declared class (expertMcp.ts).
 it('answers an MCP technical question that only names a prohibition, without holding the run for the owner',async()=>{
  let asked:unknown;
  const {rt,item}=await setup('normal',async req=>{
   if(req.mode==='read_only')return {answer:'Plan: verify the existing evidence.'};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   const run=rt.orchestrator.latestRun(item.id)!;
   const attempt=rt.orchestrator.attempts(run.id).at(-1)!;
   const {roadmapTaskFingerprint}=await import('../src/roadmap/agentMcp.ts');
   rt.expert.listening(4317);
   const grant=rt.expert.runAccess(req.agent,item.projectId,req.cwd,{mode:'workspace_write',owner:{type:'work_item',workItemId:item.id},expert:{runId:run.id,attemptId:attempt.id,role:'lead',host:true,taskFingerprint:roadmapTaskFingerprint(rt.workItems.get(item.id))}})!;
   const ctx=rt.expert.contextFor(grant.codex.env!.ORQESTRIA_EXPERT_RUN_TOKEN!)!;
   asked=await rt.expert.call(ctx,'ask_expert',{agent:'Verifier',role:'opinion',class:'technical',contextLevel:'run',questionId:'security-evidence',question:'Audit the security checks; do not bypass authentication.'});
   grant.release();
   return {answer:'The implementation is complete.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(asked).toMatchObject({caution:['access']});
  expect((asked as {toPerson?:true}).toPerson).toBeUndefined();
  expect(rt.orchestrator.getRun(run.id).blockedDetail ?? {}).not.toMatchObject({code:'lead_question',class:'owner'});
 });
 it('consults a fallback question with prohibition wording as the technical question it was declared',async()=>{
  let writes=0;
  const {rt,item}=await setup('normal',req=>{
   if(req.mode==='read_only')return {answer:'Plan: verify the existing evidence.'};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   writes++;
   const question='Audit the security checks; do not bypass authentication.';
   return {answer:'```orqestria-question\n'+JSON.stringify({agent:'Verifier',role:'opinion',class:'technical',contextLevel:'run',questionId:'security-evidence',question})+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(writes).toBe(1);
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'technical',questionId:'security-evidence'});
 });
 it('detects an unavailable required final review before dispatching implementation',async()=>{
  const {rt,backend,item,project}=await setup('normal');
  const checker=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.agents.deactivateInProject(project.id,checker.id,'person');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(item.id)?.blockedDetail).toMatchObject({code:'dynamic_final_reviewer_missing'});
  expect(backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write')).toHaveLength(0);
  expect(rt.agents.listForProject(project.id).some(a=>a.id===checker.id)).toBe(false);
 });
 it('gives the writing lead its acceptance criteria as its goal, and reviewers their own verification goal',async()=>{
  const {rt,backend,item}=await setup('normal');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const leads=backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write');
  expect(leads.length).toBeGreaterThan(0);
  expect(leads.every(c=>c.goal?.includes('1. The saved file contains durable data')&&c.goal.includes('your last message is the complete final answer'))).toBe(true);
  expect(backend.calls.filter(c=>c.role==='reviewer').every(c=>c.goal?.includes('verdict'))).toBe(true);
 });
 it('has a named final reviewer who keeps writing prose turn its own review into the format, instead of stopping the work',async()=>{
  const prose='I checked the saved file and it contains durable data, so the first acceptance criterion is met. The change is small and clear, and I have no objections. '.repeat(3);
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer'&&req.agent.name==='Cleo')return {answer:req.prompt.includes('not in the format the orchestrator reads')?JSON.stringify({verdict:'approved',summary:'Checked the saved file',findings:[],verified:[1]}):prose};
   if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',summary:'Checked the saved file',findings:[],verified:[1]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');return {answer:'Saved.'};
  });
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id,cleo.id]}},'test');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const conversion=backend.calls.find(c=>c.agent.name==='Cleo'&&c.prompt.includes('not in the format the orchestrator reads'))!;
  // It is told what a final review needs, and never to claim a check its review does not state.
  expect(conversion.prompt).toContain('"verified" is required');
  expect(conversion.prompt).toContain('never add a number your review does not state');
  expect(rt.workItems.get(item.id).state).toBe('done');
 });
 it.each(['approved','invalid','unavailable'] as const)('requires every named final reviewer, including Cleo (%s)',async result=>{
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:req.agent.name==='Cleo'&&result==='invalid'?'Not a review':JSON.stringify({verdict:'approved',summary:'Checked the saved file',findings:[],verified:[1]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');return {answer:'Saved. Cleo handoff prepared.'};
  });
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id,cleo.id]}},'test');
  if(result==='unavailable')rt.agents.update(cleo.id,{active:false},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  if(result==='approved'){
   expect(backend.calls.filter(c=>c.role==='reviewer').map(c=>c.agent.id).sort()).toEqual([verifier.id,cleo.id].sort());
   expect(backend.calls.filter(c=>c.role==='reviewer').every(c=>c.prompt.includes('Assigned final reviewers: Verifier, Cleo'))).toBe(true);
   expect(rt.workItems.get(item.id).state).toBe('done');
   expect((await rt.integration.integrate(item.id,'test')).state).toBe('completed');
  }else{
   expect(rt.workItems.get(item.id).state).toBe('blocked');
   expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
  }
 });

 it.each(['missing','stale'] as const)('refuses manual completion and integration with %s named-review proof',async proof=>{
  const {rt,item}=await setup('normal');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const cleo=proof==='missing'?rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test'):rt.agents.list().find(a=>a.name==='Verifier')!;
  if(proof==='stale')rt.db.prepare("UPDATE reviews SET artifact_hash='previous-artifact' WHERE reviewer_agent_id=?").run(cleo.id);
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[cleo.id]}},'test');
  await expect(rt.integration.integrate(item.id,'test')).rejects.toMatchObject({code:'conflict'});
  rt.db.prepare("UPDATE work_items SET state='validating' WHERE id=?").run(item.id);
  expect(()=>rt.workItems.transition(item.id,'done',{actor:'test'})).toThrow();
 });

 it('seats a teammate the description names for the closing, up to the reviewer limit',async()=>{
  const {rt,backend,item}=await setup('normal');
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{description:'Save durable data. A rész végén Cleo vezeti a dokumentációs lezárást.',allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id]}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).manualReviewerIds).toEqual([verifier.id,cleo.id]);
  expect(backend.calls.filter(c=>c.role==='reviewer').map(c=>c.agent.name).sort()).toEqual(['Cleo','Verifier']);
  expect(rt.events.matching(item.projectId,'work_item.reviewer_seated','workItemId',item.id)).toHaveLength(1);
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
 });

 it('leaves the reviewers as they are when the seats are full',async()=>{
  const {rt,item}=await setup('normal');
  rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const others=['Ann','Ben','Cid'].map(name=>rt.agents.create({name,role:'Reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test').id);
  rt.workItems.update(item.id,{description:'Save durable data. A rész végén Cleo vezeti a lezárást.',allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:others}},'test');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).manualReviewerIds).toEqual(others);
  expect(rt.events.matching(item.projectId,'work_item.reviewer_seated','workItemId',item.id)).toHaveLength(0);
 });

 it('does not seat a named teammate again whom the person removed from the reviewers',async()=>{
  let verifierReviews=0;
  const {rt,backend,item}=await setup('normal',req=>{
   // Cleo approves whenever she sits; the Verifier rejects twice, so the run blocks on its rounds with Cleo seated.
   if(req.role==='reviewer'&&req.agent.name==='Cleo')return {answer:JSON.stringify({summary:'Closed',verdict:'approved',verified:[1],findings:[]})};
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked',verdict:++verifierReviews<=2?'changes_requested':'approved',verified:verifierReviews<=2?[]:[1],findings:verifierReviews<=2?[{severity:'major',criterion:1,location:'saved.txt:1',evidence:'empty',fix:'write it'}]:[]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');return {answer:'Saved.'};
  });
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{description:'Save durable data. A rész végén Cleo vezeti a lezárást.',allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id]}},'test');
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).manualReviewerIds).toEqual([verifier.id,cleo.id]);
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'review_rounds'});
  // The person takes Cleo out again; the runtime's seating does not argue.
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id]}},'person');
  const before=backend.calls.filter(c=>c.role==='reviewer'&&c.agent.name==='Cleo').length;
  rt.orchestrator.resume(item.id,'user','Go on.');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).manualReviewerIds).toEqual([verifier.id]);
  expect(backend.calls.filter(c=>c.role==='reviewer'&&c.agent.name==='Cleo').length).toBe(before);
 });

 it('seats the named teammate when a blocked run is resumed with the sentence added',async()=>{
  let reviews=0;
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked',verdict:++reviews<=2?'changes_requested':'approved',verified:reviews<=2?[]:[1],findings:reviews<=2?[{severity:'major',criterion:1,location:'saved.txt:1',evidence:'empty',fix:'write it'}]:[]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');return {answer:'Saved.'};
  });
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id]}},'test');
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'review_rounds'});
  rt.workItems.update(item.id,{description:'Save durable data. A rész végén Cleo vezeti a lezárást.'},'test');
  rt.orchestrator.resume(item.id,'user','Cleo closes it.');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).manualReviewerIds).toEqual([verifier.id,cleo.id]);
  expect(backend.calls.filter(c=>c.role==='reviewer'&&c.agent.name==='Cleo').length).toBeGreaterThan(0);
 });

 it.each(['reconcile','recover','queued'] as const)('does not revive a superseded review during %s',async recovery=>{
  let writes=0,reviews=0;
  let began!:()=>void,finish!:()=>void;
  const started=new Promise<void>(r=>{began=r;}), gate=new Promise<void>(r=>{finish=r;});
  const {rt,item,project}=await setup('normal',async req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked the saved value against criterion 1',verdict:++reviews<=2?'changes_requested':'approved',verified:reviews<=2?[]:[1],findings:reviews<=2?[{severity:'major',criterion:1,location:'saved.txt',evidence:'The complete saved value is missing',fix:'Save the complete value'}]:[]})};
   if(req.role!=='lead'||req.phase!=='dynamic')return {answer:'No recovery action.'};
   if(++writes===3){began();await gate;}
   writeFileSync(join(req.cwd,'saved.txt'),`durable data ${writes}\n`);return {answer:'Saved the value.'};
  });
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'review_rounds'});
  const old=rt.orchestrator.attempts(run.id).at(-1)!;
  rt.orchestrator.resume(item.id,'user','Correct the remaining findings.');await started;
  // Legacy persisted state from 0.5.1444/1448 must also be safe after an update.
  rt.db.prepare('UPDATE phase_attempts SET state=? WHERE id=?').run(recovery==='queued'?'queued':'reviewing',old.id);
  try {
   if(recovery==='recover')await rt.orchestrator.recover().orphansStopped;
   else rt.orchestrator.reconcile(project.id);
   await new Promise(r=>setTimeout(r,100));
   expect(rt.orchestrator.getRun(run.id).state).toBe('active');
   expect(rt.orchestrator.executions(run.id).filter(e=>e.state==='running')).toHaveLength(1);
  } finally {finish();await rt.orchestrator.waitForIdle();}
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(writes).toBe(3);expect(reviews).toBe(3);
 });

 it('allows one repair after an authorized restart without counting earlier rejected rounds',async()=>{
  let writes=0,reviews=0;
  const {rt,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked the saved value against criterion 1',verdict:++reviews<=3?'changes_requested':'approved',verified:reviews<=3?[]:[1],findings:reviews<=3?[{severity:'major',criterion:1,location:'saved.txt',evidence:`Missing part ${reviews}`,fix:`Save part ${reviews}`}]:[]})};
   if(req.role!=='lead'||req.phase!=='dynamic')return {answer:'No recovery action.'};
   writeFileSync(join(req.cwd,'saved.txt'),`durable data ${++writes}\n`);return {answer:'Saved the value.'};
  });
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'review_rounds'});
  rt.orchestrator.resume(item.id,'user','Apply the specific correction and verify it.');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');expect(reviews).toBe(4);expect(writes).toBe(4);
 });

 it('aborts the live writer when recovery discovers an unsettled earlier effect',async()=>{
  let writes=0,reviews=0,finish!:()=>void,began!:()=>void,signal:AbortSignal|undefined;
  const gate=new Promise<void>(r=>{finish=r;}),started=new Promise<void>(r=>{began=r;});
  const {rt,item,project}=await setup('normal',async req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked the saved value against criterion 1',verdict:'changes_requested',verified:[],findings:[{severity:'major',criterion:1,location:'saved.txt',evidence:`Missing part ${++reviews}`,fix:'Save the complete value'}]})};
   if(req.role!=='lead'||req.phase!=='dynamic')return {answer:'No recovery action.'};
   if(++writes===3){signal=req.signal;began();await gate;return {ok:false,cancelled:req.signal.aborted};}
   writeFileSync(join(req.cwd,'saved.txt'),`durable data ${writes}\n`);return {answer:'Saved.'};
  });
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const old=rt.orchestrator.attempts(run.id).at(-1)!;
  rt.orchestrator.resume(item.id,'user','Continue the correction.');await started;
  // Simulate a legacy interrupted writer whose external result is not known.
  rt.db.prepare("UPDATE executions SET state='interrupted', step_key=step_key || ':unsettled' WHERE attempt_id=? AND role='lead'").run(old.id);
  rt.db.prepare("UPDATE phase_attempts SET state='executing' WHERE id=?").run(old.id);
  try {rt.orchestrator.reconcile(project.id);expect(signal?.aborted).toBe(true);expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');}
  finally {finish();await rt.orchestrator.waitForIdle();}
  expect(rt.workItems.get(item.id).state).toBe('blocked');expect(reviews).toBe(2);
 });

 it('waits for an invalidated writer to exit before starting its replacement',async()=>{
  let writes=0,finish!:()=>void,began!:()=>void;
  const gate=new Promise<void>(r=>{finish=r;}),started=new Promise<void>(r=>{began=r;});
  const {rt,item}=await setup('light',async req=>{
   if(req.role!=='lead'||req.phase!=='dynamic')return {answer:'No recovery action.'};
   if(++writes===1){began();await gate;}
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');return {answer:'Saved.'};
  });
  await rt.orchestrator.start(item.id,'test');await started;
  rt.orchestrator.requestChanges(item.id,'Use the corrected value','user');
  try {await new Promise(r=>setTimeout(r,100));expect(writes).toBe(1);}
  finally {finish();await rt.orchestrator.waitForIdle();}
  expect(writes).toBe(2);expect(rt.workItems.get(item.id).state).toBe('done');
 });

 it('keeps final Dynamic verification when retrying only a merge resolution',async()=>{
  const {rt,item}=await setup('normal');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  rt.workItems.reopen(item.id,{actor:'test',reason:'Merge validation'});
  const retry=await rt.orchestrator.start(item.id,'test',{mergeResolutionOnly:true});await rt.orchestrator.waitForIdle();
  expect(retry.phases).toContain('dynamic');
  expect(rt.workItems.get(item.id).state).toBe('done');
 });

 it('rejects a start override that bypasses Dynamic before and after the contract is frozen',async()=>{
  const {rt,item}=await setup('light');
  await expect(rt.orchestrator.start(item.id,'test',{template:'small'})).rejects.toThrow();
  expect(rt.workItems.get(item.id).dynamicContract).toBeNull();
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  rt.workItems.reopen(item.id,{actor:'test',reason:'Additional check under original limits'});
  await expect(rt.orchestrator.start(item.id,'test',{template:'small'})).rejects.toThrow();
 });

 it('cannot reuse review evidence from the artifact before a failing-test repair',async()=>{
  let writes=0;
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',verified:writes===1?[1]:[],findings:[]})};
   writeFileSync(join(req.cwd,'saved.txt'),++writes===1?'broken data':'durable data');return {answer:'Saved the value.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(backend.calls.filter(c=>c.role==='reviewer')).toHaveLength(3);
  expect(rt.workItems.get(item.id).state).toBe('blocked');
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'evidence_missing'});
 });

 it('does not reuse an agent decision as owner approval, but accepts a recorded human answer',async()=>{
  const {rt,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'new-paid-plan',class:'direction',basis:'person',choice:'Buy an additional paid subscription',why:'Requested plan',reversible:false}])+'\n```'};
  });
  recordReviewDecision(rt.knowledge,{projectId:item.projectId,workItem:item,phase:'dynamic',questions:['new-paid-plan'],questionIds:['new-paid-plan'],decision:'Use a trial for now',why:'Local technical choice',decidedBy:'Builder'});
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question'});
  rt.orchestrator.resume(item.id,'user','The requested subscription is approved.',{personConfirmed:true});
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
 });

 it.each([
  ['goals','Keep the order timeline as rows','recorded'],
  ['assumed','Keep the order timeline as rows','asked'],
  ['goals','Buy an additional paid subscription for the timeline','asked'],
 ] as const)('a direction decision with basis %s ("%s") is %s when the owner allowed direction decisions',async(basis,choice,outcome)=>{
  const {rt,item,project}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'timeline-shape',class:'direction',basis,choice,why:'Reports read it',reversible:true}])+'\n```'};
  });
  const lead=rt.agents.list().find(a=>a.name==='Builder')!;
  rt.projectLead.initialize(project.id,{agentId:lead.id,autonomy:'autonomous',instructions:'',allowances:['direction_decisions']},'person');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  if(outcome==='asked'){
   expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'owner'});
   expect(rt.events.matching(project.id,'authority.allowance_used','workItemId',item.id)).toHaveLength(0);
  }else{
   expect(rt.workItems.get(item.id).state).toBe('done');
   expect(projectDecidedAnswer(rt.knowledge,project.id,'timeline-shape',false,item.id)).toBe(choice);
   expect(rt.events.matching(project.id,'authority.allowance_used','workItemId',item.id).map(e=>e.payload)).toMatchObject([{allowance:'direction_decisions'}]);
   // The hub says it in the task's conversation (chat.ts followRun), after the event.
   await rt.chat.idle();await new Promise(resolve=>setTimeout(resolve,20));
   const task=rt.chat.tasks.forWorkItem(item.id)!;
   expect(rt.chat.messages(task.conversationId).map(message=>message.note).filter(note=>note?.kind==='allowance_used')).toMatchObject([{allowance:'direction_decisions',label:choice}]);
  }
 });

 it.each([
  {
   questionId:'content-host-preview-repair',
   choice:'Projektben tárolt indítási recept, initialize adatbázis-stratégia, azonos konfigurációjú Vite API build és közvetlen PHP fejlesztői szerver helyi OPcache nélkül.',
   why:'Megoldja a tényleges host-indítás adatbázis-, build- és zárfájlhibáját; két friss try_launch HTTP 200 eredményt adott, meglévő adatok törlése nélkül.',
  },
  {
   questionId:'local-security-tooling-repair',
   choice:'Repair the local dependency resolver to use the security scanner already declared in the project lockfile.',
   why:'The existing scanner now runs successfully; the repair does not bypass authentication or purchase a new subscription.',
  },
 ])('reviews a completed technical repair without inventing an owner question ($questionId)',async decision=>{
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',summary:'Verified the saved file against criterion 1',findings:[],verified:[1]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   return {answer:'The local repair is complete; no new owner decision is required.\n```orqestria-decisions\n'+JSON.stringify([{...decision,class:'technical_direction',basis:'goals',reversible:true}])+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail?.code).not.toBe('lead_question');
  expect(backend.calls.some(call=>call.role==='reviewer'&&call.phase==='dynamic')).toBe(true);
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(projectDecidedAnswer(rt.knowledge,item.projectId,decision.questionId,false,item.id)).toBe(decision.choice);
 });

 it('keeps an explicit business-cost direction decision with the owner and preserves its cost',async()=>{
  const {rt,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'store-locator-maps',class:'direction',basis:'principle',choice:'Use Mapbox for the store locator',why:'Best geocoding accuracy',cost:'a new monthly subscription, about $50',reversible:true}])+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const detail=rt.orchestrator.getRun(run.id).blockedDetail as {code:string;question:string};
  expect(detail).toMatchObject({code:'lead_question',class:'owner',ownerField:'direction'});
  expect(ownerReason('autonomous',detail.question)).toBe('money');
 });

 it('offers the person the lead\'s choice and its alternatives as the answers to a direction decision',async()=>{
  const {rt,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'first-segment',class:'direction',basis:'goals',choice:'Start with small businesses',why:'They sign up without a sales call',alternatives:['Start with agencies'],reversible:true}])+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'owner',
   choices:[{label:'Start with small businesses',recommend:'They sign up without a sales call'},{label:'Start with agencies'}]});
 });

 it('keeps a direction decision the owner\'s without the allowance',async()=>{
  const {rt,item,project}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'timeline-shape',class:'direction',basis:'goals',choice:'Keep the order timeline as rows',why:'Reports read it',reversible:true}])+'\n```'};
  });
  rt.projectLead.initialize(project.id,{agentId:rt.agents.list().find(a=>a.name==='Builder')!.id,autonomy:'autonomous',instructions:''},'person');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  // The block names its field, so the owner gate keeps it for the person whatever its words (levels.ts).
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'owner',ownerField:'direction'});
 });

 it('asks the lead once to confirm a direction label before it stops the run, and goes on when the lead re-classes it',async()=>{
  // Bench g03/g08 (2026-11-25): the lead kept the agreed scope or worked around a blocked tool and still filed it as
  // direction, and the run waited for a person. A field away from those: a freight-rate table the task must not touch.
  const kept={questionId:'freight-rates-unchanged',basis:'goals',choice:'Leave the freight-rate table as it is; the owner decides whether rates may change',why:'The criteria do not ask for new rates',reversible:true};
  const {rt,backend,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   const asked=req.prompt.includes('marks 1 decision as class direction');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{...kept,class:asked?'technical_direction':'direction'}])+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail?.code).not.toBe('lead_question');
  expect(backend.calls.filter(call=>call.role==='lead'&&call.prompt.includes('marks 1 decision as class direction'))).toHaveLength(1);
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(projectDecidedAnswer(rt.knowledge,item.projectId,kept.questionId,false,item.id)).toBe(kept.choice);
 });

 it.each([true,false])('takes the person\'s decision the hub wrote down from their own message as the owner\'s answer (%s)',async fromPerson=>{
  // Coffee run 17: the person approved the disposable test databases in the hub, the speaker recorded it under
  // disposable-test-databases with basis person, and the lead cited that id; the owner gate still asked the person.
  const {rt,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data');
   return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'disposable-test-databases',class:'direction',basis:'person',choice:'A guard keeps resets to the disposable test databases',why:'The owner approved only these',reversible:true}])+'\n```'};
  });
  recordHubDecisions(rt.knowledge,{projectId:item.projectId,conversationId:'c1',title:'Coffee',decidedBy:'Orion',fromPerson,decisions:[{questionId:'disposable-test-databases',class:'direction',basis:'person',choice:'Only the disposable test databases may be reset',why:'The person approved them',reversible:true}]});
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  // Written down in an unblock step, with no message of the person's, it is still the speaker's word: asked.
  if(fromPerson)expect(rt.workItems.get(item.id).state).toBe('done');
  else expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'owner'});
 });

 it.each([false,true])('allows one final-check repair, then delegates a repeated refusal (%s)',async repeat=>{
  let writes=0,reviews=0;
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer'){
    reviews++;
    return {answer:JSON.stringify({verdict:reviews===1||repeat?'changes_requested':'approved',verified:reviews===1||repeat?[]:[1],findings:reviews===1||repeat?[{severity:'major',criterion:1,location:'saved.txt',evidence:'The save operation does not meet the original outcome',fix:'Preserve the complete saved value'}]:[]})};
   }
   writeFileSync(join(req.cwd,'saved.txt'),`durable data ${++writes}\n`);return {answer:'Saved the complete value.'};
  });
  rt.db.prepare("UPDATE work_items SET run_policy=json_set(run_policy,'$.reviewRounds',1) WHERE id=?").run(item.id);
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(backend.calls.filter(c=>c.role==='reviewer')).toHaveLength(2);
  expect(writes).toBe(2);
  expect(rt.workItems.get(item.id).state).toBe(repeat?'blocked':'done');
  if(repeat)expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'review_rounds'});
 });
 it('returns a failed test to Dynamic and requires a fresh final check',async()=>{
  let writes=0;
  const {rt,backend,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',verified:[1],findings:[]})};
   writeFileSync(join(req.cwd,'saved.txt'),++writes===1?'broken data':'durable data');return {answer:'Saved the value.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(writes).toBe(2);
  expect(backend.calls.filter(c=>c.role==='reviewer')).toHaveLength(1);
  expect(rt.orchestrator.attempts(run.id).filter(a=>a.phase==='dynamic')).toHaveLength(2);
 });

 it('adds the independent evidence requirement before freezing a Board item', async()=>{
  const {rt,item}=await setup('normal');
  rt.workItems.update(item.id,{acceptanceChecks:null},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).acceptanceChecks?.[0]).toContainEqual(expect.objectContaining({kind:'review'}));
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
 });

 it('rejects a directly started Dynamic epic before freezing or dispatching it', async()=>{
  const {rt,backend,project}=await setup('light');
  const epic=rt.workItems.create({projectId:project.id,type:'epic',template:'dynamic',title:'Full outcome',description:'Plan and split in Hub',acceptance:['Business goal met']},'test');
  await expect(rt.orchestrator.start(epic.id,'test')).rejects.toThrow();
  expect(rt.workItems.get(epic.id).dynamicContract).toBeNull();
  expect(rt.orchestrator.openRun(epic.id)).toBeNull();
  expect(backend.calls).toHaveLength(0);
 });

 it('does not accept an unasked owner decision as an autonomous technical choice',async()=>{
  const {rt,item}=await setup('light',req=>{
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   return {answer:'Done.\n```orqestria-decisions\n'+JSON.stringify([{questionId:'new-paid-plan',class:'direction',basis:'assumed',choice:'Buy an additional paid subscription',why:'Convenient',reversible:false}])+'\n```'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question'});
  expect(rt.workItems.get(item.id).state).not.toBe('done');
 });

 it('gives a used-up Dynamic run a fresh allowance of its starting size when a person restarts it, keeping the spent runs',async()=>{
  let works=false;
  const {rt,project,item}=await setup('light',req=>{
   if(works)writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   return {answer:works?'Saved data and verified it.':'Looked at the task.'};
  });
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:2}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const used=rt.orchestrator.getRun(run.id);
  expect(used.blockedDetail).toMatchObject({code:'budget_used'});
  expect(()=>rt.orchestrator.resume(item.id,'person')).toThrow();
  works=true;
  rt.orchestrator.resume(item.id,'person',undefined,{restart:true});
  const restarted=rt.orchestrator.getRun(run.id);
  expect(restarted.budget.maxExecutions).toBe(used.executionCount+2);
  expect(restarted.dynamicContract?.maxExecutions).toBe(used.executionCount+2);
  expect(rt.workItems.get(item.id).dynamicContract?.maxExecutions).toBe(used.executionCount+2);
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(rt.orchestrator.getRun(run.id).executionCount).toBeGreaterThan(used.executionCount);
 });

 it('lets a new run a person starts on a stuck Dynamic item spend its whole allowance: the item ledger agrees with the run',async()=>{
  const {rt,project,item}=await setup('light',()=>({answer:'Looked at the task.'}));
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:2}},'test');
  const first=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(first.id).state).toBe('blocked');
  // The person moves the stuck card back to Ready on the board: only a person can, so the start is theirs.
  rt.workItems.transition(item.id,'ready',{actor:'person'});
  const second=await rt.orchestrator.start(item.id,'person');
  const spent=(rt.db.prepare('SELECT COALESCE(SUM(execution_count),0) AS n FROM runs WHERE work_item_id = ?').get(item.id) as {n:number}).n;
  const contract=rt.workItems.get(item.id).dynamicContract!;
  expect(contract.maxExecutions-spent).toBeGreaterThanOrEqual(rt.orchestrator.getRun(second.id).budget.maxExecutions-rt.orchestrator.getRun(second.id).executionCount);
  await rt.orchestrator.waitForIdle();
 });

 it('names the used-up allowance, not a missing final review, when a named reviewer gets no run left, and a restart finishes it',async()=>{
  const {rt,project,item}=await setup('normal');
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id,cleo.id]}},'test');
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:2}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'budget_used'});
  // The restart's fresh allowance (the project's starting size) covers a whole round: the build and both final reviewers.
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:3}},'test');
  rt.orchestrator.resume(item.id,'person',undefined,{restart:true});
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
 });

 it('keeps the named final reviews inside the allowance: the lead starts no round its reviewers cannot judge',async()=>{
  const {rt,backend,project,item}=await setup('normal',req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({summary:'Checked',verdict:'changes_requested',verified:[],findings:[{severity:'major',criterion:1,location:'saved.txt:1',evidence:'incomplete',fix:'write all of it'}]})};
   writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');return {answer:'Saved data.'};
  });
  const cleo=rt.agents.create({name:'Cleo',role:'Documentation reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id,cleo.id]}},'test');
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:4}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const stopped=rt.orchestrator.getRun(run.id);
  expect(stopped.blockedDetail).toMatchObject({code:'budget_used'});
  // One whole round fits (build + both final reviewers); a second build that nobody could judge never starts.
  expect(backend.calls.filter(c=>c.role==='lead')).toHaveLength(1);
  expect(backend.calls.filter(c=>c.role==='reviewer')).toHaveLength(2);
  expect(stopped.executionCount).toBe(3);
 });

 it('also opens the parent Dynamic allowance that would stop a restarted child',async()=>{
  let works=false;
  const {rt,project,item}=await setup('light',req=>{
   if(works)writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
   return {answer:works?'Saved data and verified it.':'Looked at the task.'};
  });
  rt.projects.update(project.id,{settings:{...rt.projects.get(project.id).settings,maxExecutionsPerRun:2}},'test');
  const epic=rt.workItems.create({projectId:project.id,type:'epic',template:'dynamic',title:'Data',description:'Data work',acceptance:['The saved file contains durable data']},'test');
  rt.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(epic.id,item.id);
  const base={settings:structuredClone(DEFAULT_DYNAMIC_SETTINGS),revision:0,rootItemId:epic.id,coordinatorAgentId:null,coordinatorRevision:null,plannedItemIds:[item.id],reserveLimit:0,maxConsults:3};
  rt.workItems.setDynamicContract(epic.id,{...base,maxExecutions:2},'test');
  rt.workItems.setDynamicContract(item.id,{...base,maxExecutions:2},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const used=rt.orchestrator.getRun(run.id);
  expect(used.blockedDetail).toMatchObject({code:'budget_used'});
  works=true;
  rt.orchestrator.resume(item.id,'person',undefined,{restart:true});
  expect(rt.workItems.get(epic.id).dynamicContract?.maxExecutions).toBe(used.executionCount+2);
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
 });

 it('freezes limits at start and completes a light item without regular review',async()=>{
  const {rt,backend,item}=await setup('light');const run=await rt.orchestrator.start(item.id,'test',{maxExecutions:12});
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).dynamicContract?.maxExecutions).toBe(12);
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(backend.calls.filter(c=>c.role==='reviewer')).toHaveLength(0);
 });
 it.each(['normal','heavy'] as const)('checks %s once with an independent final reviewer',async weight=>{
  const {rt,backend,item}=await setup(weight);const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  const calls=backend.calls.filter(c=>c.role==='reviewer');expect(calls).toHaveLength(1);
  // The verifying seat works in the task folder with write access (reviewerWrites.test.ts).
  expect(calls[0]?.mode).toBe('workspace_write');
  expect(rt.orchestrator.attempts(run.id).find(a=>a.phase==='dynamic')?.selection.dynamicFinalReview).toMatchObject({status:'approved'});
 });

 it('parks on waiting_providers instead of dynamic_reviews_missing when a required reviewer’s provider is held for quota',async()=>{
  const {rt,item}=await setup('normal',req=>{
   if(req.role==='lead'){
    writeFileSync(join(req.cwd,'saved.txt'),'durable data\n');
    rt.monitor.recordProbe([{provider:'codex',window:'5h',source:'synthetic',observedAt:new Date().toISOString(),usedPercent:100,resetsAt:new Date(Date.now()+60_000).toISOString()}]);
    return {answer:'Saved data.'};
   }
   return {answer:JSON.stringify({summary:'Verified',verdict:'approved',verified:[1],findings:[]})};
  });
  const verifier=rt.agents.list().find(a=>a.name==='Verifier')!;
  rt.agents.update(verifier.id,{modelSelection:'manual'},'test');
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[verifier.id]}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'waiting_providers'});
 });

 it('bounds each run by its own budget so a stuck sibling or prior run never blocks another run under the same epic or chat task',async()=>{
  const {rt,project,item}=await setup('light');
  const epic=rt.workItems.create({projectId:project.id,type:'epic',template:'dynamic',title:'Epic',description:'Epic work',acceptance:['The saved file contains durable data']},'test');
  const sibling=rt.workItems.create({projectId:project.id,parentId:epic.id,type:'task',template:'dynamic',title:'Stuck sibling',description:'Sibling work',acceptance:['The saved file contains durable data'],runPolicy:{weight:'light'}},'test');
  rt.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(epic.id,item.id);
  const task=rt.chat.ensureDynamicBinding(item.id,'test')!;
  const at=new Date().toISOString();
  // Sibling burned 50 executions and item already had a completed first run of 40 executions, exhausting any shared epic/chat-task pool.
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES ('sibling-run',?,?,'dynamic','[\"dynamic\"]','blocked','{\"maxExecutions\":56}',50,?,?,?)")
   .run(project.id,sibling.id,JSON.stringify(rt.workItems.get(sibling.id).dynamicContract),at,at);
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES ('prior-run',?,?,'dynamic','[\"dynamic\"]','completed','{\"maxExecutions\":40}',40,?,?,?)")
   .run(project.id,item.id,JSON.stringify(rt.workItems.get(item.id).dynamicContract),at,at);
  const dispatchIds=Array.from({length:40},(_,i)=>`exhausted-${i}`);
  rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.leadBudget',json(?)) WHERE id=?")
   .run(JSON.stringify({version:1,originalLimit:40,granted:0,spent:40,dispatchIds}),task.id);
  const run=await rt.orchestrator.start(item.id,'test',{maxExecutions:40});
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  expect(rt.workItems.get(item.id).state).toBe('done');
 });
 it('tells the conversation each round once, in plain words, and names Orqestria for its own events',async()=>{
  const {rt,project,item}=await setup('light');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  // The run went on in the same round after a wait: its lead turn finished a second time.
  const first=rt.db.prepare("SELECT * FROM executions WHERE role='lead' AND state='succeeded' ORDER BY finished_at LIMIT 1").get() as Record<string,unknown>;
  const cols=Object.keys(first);
  rt.db.prepare(`INSERT INTO executions (${cols.join(',')}) VALUES (${cols.map(()=>'?').join(',')})`).run(...cols.map(c=>c==='id'?'resumed-turn':c==='finished_at'?'2999-01-01T00:00:00.000Z':c==='answer'?'Resumed and finished the work.':first[c]) as never[]);
  rt.events.append({projectId:project.id,type:'run.blocked',payload:{workItemId:item.id,reason:'Waiting for providers',detail:{code:'waiting_providers',providers:[{provider:'codex',hold:'limit',until:'2026-12-14T02:44:00Z'}]}},actor:'orchestrator'});
  const timeline=rt.conversation.timeline(item.id);
  const leads=timeline.filter(e=>e.kind==='lead');
  expect(new Set(leads.map(e=>e.title)).size).toBe(leads.length);
  expect(leads.find(e=>e.title===m.srv_work_timeline_round({attempt:1}))?.body).toBe('Resumed and finished the work.');
  expect(timeline.find(e=>e.kind==='milestone'&&e.block?.code==='waiting_providers')).toMatchObject({author:'Orqestria',title:m.srv_work_milestone_run_waiting()});
  expect(timeline.filter(e=>e.kind==='milestone').every(e=>e.author!=='orchestrator')).toBe(true);
 });
});

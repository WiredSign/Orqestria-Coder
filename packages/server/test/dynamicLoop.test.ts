import {afterEach,describe,expect,it,vi} from 'vitest';
import {chmodSync,existsSync,mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ScriptedBackend, type ScriptFn} from '../src/execution/backend.ts';
import type {Runtime} from '../src/runtime.ts';
import {makeRuntime,makeRepo,scratchDir} from './helpers.ts';
import {git} from '../src/git.ts';
import {DYNAMIC_TEST_FIX_ROUNDS} from '../src/workflow/dynamic.ts';

// A field far from the web UI the spec's examples come from: a CSV import that must list its rejected rows.
const CRITERION='Rejected rows are listed with their line numbers';
const runtimes:Runtime[]=[];
afterEach(()=>{for(const rt of runtimes.splice(0))rt.close();});

async function setup(custom?:ScriptFn,base?:string,testCommand?:string[]){
 const dir=scratchDir();
 const backend=new ScriptedBackend({script:custom??(req=>{
  if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'approved',summary:'Rejected rows listed with line numbers',findings:[],verified:[1]})};
  writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
 })});
 const rt=makeRuntime(dir,{},{backend});runtimes.push(rt);
 const repoPath=await makeRepo(dir);
 // A base whose check passes: the rows the default branch already lists.
 if(base){writeFileSync(join(repoPath,'rejected.txt'),base);await git(repoPath,['add','rejected.txt']);await git(repoPath,['-c','user.name=test','-c','user.email=test@localhost','-c','commit.gpgsign=false','commit','-q','-m','base']);}
 const project=await rt.projects.register({repoPath,settings:{testCommand:testCommand??['node','-e',"require('node:assert').match(require('node:fs').readFileSync('rejected.txt','utf8'),/line 3/)"]}},'test');
 const lead=rt.agents.create({name:'Importer',role:'Developer',provider:'claude-code',preferredModel:null,fallbackModels:[]},'test');
 rt.agents.create({name:'Checker',role:'Code reviewer',provider:'codex',preferredModel:null,fallbackModels:[]},'test');
 const item=rt.workItems.create({projectId:project.id,type:'task',template:'dynamic',title:'CSV import rejects',description:'List rejected CSV rows in rejected.txt',acceptance:[CRITERION],acceptanceChecks:[[{kind:'test'},{kind:'review'}]],preferredLeadAgentId:lead.id,runPolicy:{weight:'normal'}},'test');
 return {rt,backend,project,item};
}

const approve=JSON.stringify({verdict:'approved',summary:'Rejected rows listed with line numbers',findings:[],verified:[1]});
// Every Dynamic run is one lead with bounded deterministic repair (docs/single-loop-bench-2026-11-25.hu.md, 60 runs).
describe('a Dynamic run',()=>{
 it('returns failing tests to the same lead three times, then blocks',async()=>{
  // Each round is wrong in its own words, so no two test outputs are the same (the repeat rule ignores digits).
  const wrong=['alpha','bravo','charlie','delta','echo'];let round=0;
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'rejected.txt'),`${wrong[round++]}: no rows listed\n`);return {answer:'Tried to list rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const writes=backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write');
  expect(writes).toHaveLength(1+DYNAMIC_TEST_FIX_ROUNDS);
  expect(new Set(writes.map(c=>c.agent.id)).size).toBe(1);
  expect(new Set(writes.map(c=>c.cwd)).size).toBe(1);
  // Every return carries the failing check's own output, the round before it included.
  writes.slice(1).forEach((c,i)=>expect(c.prompt).toContain(`${wrong[i]}: no rows listed`));
  // The base fails too, only otherwise (it has no rejected.txt): that proves nothing about whose failure it is, so nothing is said.
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'tests_rounds',rounds:DYNAMIC_TEST_FIX_ROUNDS}});
  expect(rt.orchestrator.getRun(run.id).blockedDetail).not.toHaveProperty('ownFailure');
  // What the base said is kept with each check, so a later look can tell why a failure was or was not the base's.
  const bases=rt.events.matching(item.projectId,'tests.finished','workItemId',item.id).map(e=>e.payload.base as {verdict:string;failing?:string[]});
  expect(bases[0]?.verdict).toBe('other');
  expect(bases[0]?.failing?.join('\n')).toContain('ENOENT');
  expect(rt.workItems.get(item.id).dynamicState.recoveryPlan).toBeUndefined();
  expect(rt.events.matching(item.projectId,'run.budget_raised','workItemId',item.id)).toHaveLength(0);
 });
 it('keeps returning failing tests past the usual rounds while fewer of them fail each time',async()=>{
  // A field far from the CSV import: a tide-table parser whose failing stations go down one by one. TAP marks each with "not ok".
  const tap="const n=Number(require('node:fs').readFileSync('failing.txt','utf8'));for(let i=1;i<=n;i++)console.log('not ok '+i+' - station '+i);process.exit(n?1:0)";
  let left=6;
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'failing.txt'),String(--left));writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'Fixed one more station.'};
  },undefined,['node','-e',tap]);
  const run=await rt.orchestrator.start(item.id,'test',{maxExecutions:20});await rt.orchestrator.waitForIdle();
  const writes=backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write');
  expect(writes.length).toBeGreaterThan(1+DYNAMIC_TEST_FIX_ROUNDS);
  expect(rt.orchestrator.getRun(run.id).blockedDetail?.code).not.toBe('tests_rounds');
 });
 it('stops at the usual rounds when the number of failing tests does not go down',async()=>{
  const tap="const n=Number(require('node:fs').readFileSync('failing.txt','utf8'));for(let i=1;i<=n;i++)console.log('not ok '+i+' - station '+i+' '+Date.now());process.exit(1)";
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'failing.txt'),'2');return {answer:'Tried again.'};
  },undefined,['node','-e',tap]);
  const run=await rt.orchestrator.start(item.id,'test',{maxExecutions:20});await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'tests_rounds'}});
  expect(backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write').length).toBeLessThanOrEqual(1+DYNAMIC_TEST_FIX_ROUNDS);
 });
 it('judges what follows a gate left open afresh: the rounds that stalled on it do not count against the next step',async()=>{
  // Orqestria Finance (2026-12-15): 25 test rounds stalled on checks this machine refuses; the tests were left open and
  // the try-out then found a real product failure, but the run still counted as stalled, so the lead's repair of that
  // new failure went to the person as recovery exhausted.
  const {rt,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'rejected.txt'),'no rows listed\n');return {answer:'Tried to list rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'tests_rounds'}});
  expect(rt.orchestrator.getRun(run.id).progress?.stall).toBeGreaterThanOrEqual(2);
  expect(rt.orchestrator.continueWithOpenPoints(item.id,'test')).toMatchObject({gate:'tests'});
  expect(rt.orchestrator.getRun(run.id).progress?.stall).toBe(0);
  await rt.orchestrator.waitForIdle();
 });
 it('sweeps review copies no running review owns before making a new one',async()=>{
  // 2026-12-15: ten review copies (0.3-4 GB each) were left beside Finance's tasks by reviews a restart cut short; the disk
  // filled and the tests failed with "disk I/O error". A copy no review of this runtime owns is a leftover.
  const {rt,item,project}=await setup(req=>{
   if(req.role==='reviewer'){expect(existsSync(req.cwd)).toBe(true);return {answer:approve};}
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
  });
  const root=join(rt.config.worktreeRoot,project.id);
  const leftovers=[join(root,'old-task.review-0a1b2c3d'),join(root,'old-task.review-4e5f6a7b')];
  for(const dir of leftovers){mkdirSync(join(dir,'node_modules','pkg'),{recursive:true});writeFileSync(join(dir,'node_modules','pkg','x.js'),'x');}
  // A package may ship a folder nobody can enter (pngjs: drw-r--r--); a plain recursive delete stops on it.
  chmodSync(join(leftovers[0]!,'node_modules','pkg'),0o644);
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  for(const dir of leftovers)expect(existsSync(dir)).toBe(false);
  // The run's own copies go with their reviews.
  expect(readdirSync(root).filter(name=>name.includes('.review-'))).toEqual([]);
 });
 it('says a failure is the work\'s own when the default branch passes the same check',async()=>{
  // 2026-12-15: a lead parked a run for a day, taking its failing tests for the default branch's; the card now says which it is.
  const wrong=['alpha','bravo','charlie','delta','echo'];let round=0;
  const {rt,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'rejected.txt'),`${wrong[round++]}: no rows listed\n`);return {answer:'Rewrote the rejected rows.'};
  },'line 3: missing amount\n');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'tests_rounds',ownFailure:true}});
  expect(rt.orchestrator.getRun(run.id).blockedReason).toContain('The default branch passes this check');
  expect(rt.events.matching(item.projectId,'tests.finished','workItemId',item.id)[0]?.payload.base).toEqual({verdict:'passed'});
 });
 it('stops a task at its token limit for the person, and goes on when the person lets it',async()=>{
  // 2026-12-15: one task spent 116 agent runs without a cost bound the person had set; the engine now stops it at one.
  let round=0;
  const {rt,item,project}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve,usage:{inputTokens:400_000,outputTokens:10_000}};
   writeFileSync(join(req.cwd,'rejected.txt'),`round ${round++}: no rows listed\n`);return {answer:'Tried again.',usage:{inputTokens:600_000,outputTokens:20_000,cacheReadTokens:9_000_000}};
  });
  rt.boardSettings.save(project.id,{maxTaskTokensMillions:1},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const blocked=rt.orchestrator.getRun(run.id);
  expect(blocked).toMatchObject({state:'blocked',blockedDetail:{code:'token_budget_used',scope:'task',max:1}});
  // Cache reads are not fresh tokens: two runs of 620k + 410k crossed the 1M limit, not the 9M read from the cache.
  expect(rt.db.prepare('SELECT COUNT(*) AS n FROM executions WHERE run_id = ?').get(run.id)).toEqual({n:2});
  // A resume for any other reason grants nothing: a retry cannot step around the limit.
  rt.db.prepare(`UPDATE runs SET blocked_detail = '{"code":"licence"}' WHERE id = ?`).run(run.id);
  rt.orchestrator.resume(item.id,'user');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'token_budget_used'}});
  expect(rt.db.prepare('SELECT COUNT(*) AS n FROM executions WHERE run_id = ?').get(run.id)).toEqual({n:2});
  // Going on from the limit itself grants one more limit's worth, then the run stops again.
  rt.orchestrator.resume(item.id,'user');await rt.orchestrator.waitForIdle();
  expect(rt.db.prepare('SELECT COUNT(*) AS n FROM executions WHERE run_id = ?').get(run.id)).toEqual({n:4});
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'token_budget_used',scope:'task'}});
 });
 it('names the token limit when it stops the reviewers, and the same result goes to them once the person lets it on',async()=>{
  // 2027-01-01: the limit was reached as the lead finished; each seat was stored as an invalid review, so the lead was told reviews were missing and worked around a cost decision.
  const {rt,item,project,backend}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.',usage:{inputTokens:1_100_000,outputTokens:20_000}};
  });
  rt.boardSettings.save(project.id,{maxTaskTokensMillions:1},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'token_budget_used',scope:'task',max:1}});
  expect(rt.db.prepare('SELECT COUNT(*) AS n FROM reviews').get()).toEqual({n:0});
  rt.orchestrator.resume(item.id,'user');await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(backend.calls.filter(c=>c.role==='lead'&&c.mode==='workspace_write')).toHaveLength(1);
 });
 it('goes on past a reviewer finding the default branch has too, and opens one repair task for it',async()=>{
  // A field far from the Finance case: a CSV import whose project's own sandbox suite cannot run on this machine.
  const found={severity:'major',kind:'fix',cause:'environment',requirement:'execution_policy',onDefaultBranch:true,location:'test/sandbox.test.ts:12',evidence:'The sandbox suite fails on the base commit the same way',fix:'Run it on a machine that allows sandboxing'};
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:JSON.stringify({verdict:'changes_requested',summary:'One failure the default branch has too',findings:[found],verified:[1]})};
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).blockedDetail).toBeNull();
  expect(rt.workItems.get(item.id).state).toBe('done');
  expect(backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write')).toHaveLength(1);
  const repairs=rt.workItems.list(item.projectId).filter(w=>w.description.includes('orqestria:base-check-repair'));
  expect(repairs).toHaveLength(1);
  expect(repairs[0]!.description).toContain('test/sandbox.test.ts:12');
  // Orqestria Finance (2026-12-14): the repair task sat in the Backlog for eleven hours, where agent-opened work never
  // starts. The task that owns an obstacle is queued to start like planned work.
  expect(rt.orchestrator.latestRun(repairs[0]!.id)).not.toBeNull();
 });
 it('stops revising once every finding the reviewers report again is the machine\'s, not the work\'s',async()=>{
  // Orqestria Finance (2026-12-15): the reviewers reported for four rounds that a nested sandbox cannot start on this
  // machine (cause 'environment'); no revision of the code could change that, and the rounds used up the allowance.
  // A field far from that case: a CSV import whose network check this machine's firewall refuses.
  const found={severity:'major',kind:'fix',cause:'environment',criterion:1,location:'test/import.test.ts:40',evidence:'The upload check cannot reach the bucket: this machine refuses the connection',fix:'Prove the upload where the bucket is reachable'};
  let reviews=0;
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer'){reviews+=1;return {answer:JSON.stringify({verdict:'changes_requested',summary:'The upload is unproven here',findings:[reviews>1?{...found,repeats:'F1'}:found],verified:[1]})};}
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  // The first revision may still change how the check runs; once the same finding comes back, another round cannot.
  expect(backend.calls.filter(c=>c.role==='lead'&&c.phase==='dynamic'&&c.mode==='workspace_write')).toHaveLength(2);
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'review_repeated'}});
 });
 it('goes on past a finding of the machine already left open, without recording it twice',async()=>{
  // Orqestria Finance (2026-12-15): a review finding of the machine was left open, the failing tests sent the work back,
  // and the next review named the same places again; one open point per gate refused it and the task waited for a person.
  const found={severity:'major',kind:'fix',cause:'environment',criterion:1,location:'test/import.test.ts:40',evidence:'The upload check cannot reach the bucket: this machine refuses the connection',fix:'Prove the upload where the bucket is reachable'};
  let reviews=0;
  const {rt,item}=await setup(req=>{
   if(req.role==='reviewer'){reviews+=1;return {answer:JSON.stringify({verdict:'changes_requested',summary:'The upload is unproven here',findings:[reviews>1?{...found,repeats:'F1'}:found],verified:[1]})};}
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id)).toMatchObject({state:'blocked',blockedDetail:{code:'review_repeated'}});
  const point=(location:string)=>({phase:'dynamic',gate:'review',lines:[`${location}: earlier words for it`],at:'2026-12-15T11:41:16.173Z'});
  const recovery=()=>JSON.parse((rt.db.prepare('SELECT recovery_state FROM runs WHERE id = ?').get(run.id) as {recovery_state:string}).recovery_state);
  const before=recovery();
  const keep=(points:unknown[])=>rt.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({...before,openPoints:points}),run.id);
  // Another place already open at this gate: what is new here is not left open by itself.
  keep([point('test/export.test.ts:9')]);
  expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(false);
  // The same places, worded otherwise: it is the point already open, so the run goes on with it.
  keep([point(found.location)]);
  expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(true);
  expect(rt.orchestrator.continueWithOpenPoints(item.id,'test')).not.toBeNull();
  expect(recovery().openPoints).toHaveLength(1);
 });
 // The owner (2026-12-16): an agent that finds the plan was wrong may rewrite the acceptance criteria and anything else
 // to finish, at least as freely as a CLI in its goal mode, wherever the person gave the task autonomy.
 const leadRewords=(level:'autonomous'|'auto')=>async()=>{
  const revised='Rejected rows are listed in rejected.txt, one per line';
  const {rt,backend,item,project}=await setup(req=>{
   if(req.role==='reviewer')return {answer:approve};
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');
   return {answer:'The import lists rejected rows. Line numbers are not in the source data, so the criterion asked for something the input cannot give.\n```orqestria-criteria\n'+JSON.stringify([{criterion:0,to:revised,why:'The CSV has no line numbers to list.',keepsOutcome:true}])+'\n```'};
  });
  rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('conv-free', ?, NULL, 'Import', 't', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')").run(project.id);
  rt.chat.tasks.create({id:'task-free',conversationId:'conv-free',projectId:project.id,speakerAgentId:null,originMessageId:null,title:item.title,summary:'',consult:[],path:'chat',autonomy:level,status:'running',settings:rt.chat.hubSettings(project.id)},'t');
  rt.chat.tasks.update('task-free',{workItemIds:[item.id]},'t');
  await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const leadPrompt=backend.calls.find(c=>c.role==='lead'&&c.phase==='dynamic')!.prompt;
  const revisions=rt.events.matching(item.projectId,'work_item.criterion_revised','workItemId',item.id);
  return {rt,item,backend,leadPrompt,revisions,revised};
 };
 it('lets the lead rewrite a criterion it finds wrong while it works, at Autonomous, and judges the work on the new wording',async()=>{
  const {rt,item,backend,leadPrompt,revisions,revised}=await leadRewords('autonomous')();
  expect(leadPrompt).toContain('orqestria-criteria');
  expect(rt.workItems.get(item.id).acceptance[0]).toBe(revised);
  expect(revisions).toHaveLength(1);
  expect(revisions[0]!.payload).toMatchObject({from:CRITERION,to:revised,why:'The CSV has no line numbers to list.'});
  const rp=backend.calls.filter(c=>c.role==='reviewer').map(c=>c.prompt);
  expect(rp.some(p=>p.includes(revised))).toBe(true);
 });
 it('keeps the criteria as agreed below Autonomous: the person decides what done means there',async()=>{
  const {rt,item,leadPrompt,revisions}=await leadRewords('auto')();
  expect(leadPrompt).not.toContain('orqestria-criteria');
  expect(rt.workItems.get(item.id).acceptance[0]).toBe(CRITERION);
  expect(revisions).toHaveLength(0);
 });
 it('has no reviewer-edit round',async()=>{
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer'){
    if(req.mode==='workspace_write')writeFileSync(join(req.cwd,`review-${req.agent.name}.md`),'tightened\n');
    return {answer:approve};
   }
   writeFileSync(join(req.cwd,'rejected.txt'),'line 3: missing amount\n');return {answer:'The import lists rejected rows.'};
  });
  const second=rt.agents.create({name:'Auditor',role:'Code reviewer',provider:'claude-code',preferredModel:null,fallbackModels:[]},'test');
  const realForRun=rt.mcp.forRun.bind(rt.mcp);
  const mcpRuns=vi.spyOn(rt.mcp,'forRun').mockImplementation(async(...args)=>{
   const found=await realForRun(...args);
   return {...found,servers:[...found.servers,{name:'context7',instruction:'Read library documentation.',builtin:true,tools:['query-docs']}]};
  });
  const checker=rt.agents.list().find(a=>a.name==='Checker')!;
  rt.workItems.update(item.id,{allocation:{mode:'manual',leadAgentId:item.preferredLeadAgentId,reviewerAgentIds:[checker.id,second.id]}},'test');
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  const reviews=backend.calls.filter(c=>c.role==='reviewer');
  const worktree=rt.worktrees.forWorkItem(item.id)!;
  expect(reviews.length).toBeGreaterThanOrEqual(2);
  // Each reviewer may run anything, writing tests included, in a disposable copy of the reviewed commit, never in the work.
  expect(reviews.every(c=>c.mode==='workspace_write'&&c.cwd!==worktree.path)).toBe(true);
  for (const review of reviews) {
   expect(review.prompt).toContain('You work in an isolated copy of the exact reviewed commit');
   expect(review.prompt).toContain('run focused tests and local browser interactions');
   expect(review.prompt).not.toContain('Do not run tests, builds, installs or anything that changes files or state');
   expect(review.prompt).not.toContain('This run only reads: Claude Code');
  }
  expect(new Set(reviews.map(c=>c.cwd)).size).toBe(reviews.length);
  const reviewScopes=mcpRuns.mock.calls.map(call=>call[3]).filter(scope=>scope?.roadmap?.role==='reviewer');
  expect(reviewScopes.length).toBeGreaterThanOrEqual(2);
  expect(reviewScopes.every(scope=>scope?.mode==='read_only'&&reviews.some(review=>review.cwd===scope.browserVerification?.cwd))).toBe(true);
  expect(existsSync(join(worktree.path,'review-Checker.md'))||existsSync(join(worktree.path,'review-Auditor.md'))).toBe(false);
  expect(reviews.every(c=>!existsSync(c.cwd))).toBe(true);
  expect(rt.orchestrator.attempts(run.id).some(a=>a.selection.reviewerEditCommit!==undefined||a.selection.reviewerEditRound)).toBe(false);
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
 });
 // Thin host step 3 (docs/superpowers/plans/2026-11-27-thin-host.md): the final review is advice the lead answers
 // round after round; the run's allowance, not a round counter, ends a review that never approves.
 it('goes on revising after the final review sends it back, while its allowance lasts',async()=>{
  const reject=JSON.stringify({verdict:'changes_requested',summary:'Line numbers missing',verified:[],findings:[{severity:'major',criterion:1,location:'rejected.txt:1',evidence:'The rejected row has no line number',fix:'Print the line number'}]});
  let lead=0,reviews=0;
  const {rt,backend,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:++reviews<=3?reject:approve, sessionId:`review-session-${reviews}`};
   writeFileSync(join(req.cwd,'rejected.txt'),`line 3: missing amount (${++lead})\n`);return {answer:'Listed the rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
  expect(backend.calls.filter(c=>c.role==='lead'&&c.mode==='workspace_write')).toHaveLength(4);
  expect(backend.calls.filter(c=>c.role==='reviewer').every(c=>!c.resumeSessionId)).toBe(true);
  for (const execution of rt.orchestrator.executions(run.id).filter(e=>e.role==='reviewer')) {
   const selection=rt.orchestrator.attempts(run.id).find(a=>a.id===execution.attemptId)!.selection;
   expect((selection.executionCwds as Record<string,string>)[String(execution.id)]).toContain('.review-');
  }
 });
 it('ends a final review that never approves on the run\'s allowance',async()=>{
  const reject=JSON.stringify({verdict:'changes_requested',summary:'Line numbers missing',verified:[],findings:[{severity:'major',criterion:1,location:'rejected.txt:1',evidence:'The rejected row has no line number',fix:'Print the line number'}]});
  let lead=0;
  const {rt,item}=await setup(req=>{
   if(req.role==='reviewer')return {answer:reject};
   writeFileSync(join(req.cwd,'rejected.txt'),`line 3: missing amount (${++lead})\n`);return {answer:'Listed the rejected rows.'};
  });
  const run=await rt.orchestrator.start(item.id,'test');await rt.orchestrator.waitForIdle();
  // The allowance: its executions or the agents' exchange rounds of the Board settings, whichever runs out first.
  expect(['budget_used','exchange_limit']).toContain(rt.orchestrator.getRun(run.id).blockedDetail?.code);
 });
});


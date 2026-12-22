import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
const active: Runtime[] = [];
afterEach(async () => { for (const rt of active.splice(0)) { await rt.chat.idle(); rt.close(); } });
const fence = (name: string, value: unknown) => '```' + name + '\n' + JSON.stringify(value) + '\n```';
const child = { title: 'Save', description: 'Save profile', acceptance: ['Survives reload'], workflow: 'dynamic', lead: { agent: 'Owner' }, reviewers: [] };
const spec = { ...child, title: 'Save profile', askBeforeStart: true, subtasks: [child, { ...child, title: 'Load' }] };
async function setup(limit = 40, consult = false) {
  const dir = scratchDir(); let rt: Runtime; const charged: unknown[] = [];
  const backend = new ScriptedBackend({ script: req => {
    if (req.prompt.includes('Now write the specification') || req.prompt.includes('asks for your view before writing its specification')) {
      const row = rt.db.prepare('SELECT settings FROM chat_tasks ORDER BY rowid DESC LIMIT 1').get() as {settings:string}; charged.push(JSON.parse(row.settings).leadBudget);
      return { answer: req.prompt.includes('Now write the specification') ? fence('orqestria-task-spec', spec) : 'Check persistence.' };
    }
    return { answer: fence('orqestria-task', { title: 'Save profile', summary: 'Persistent profile', consult: consult ? ['Guest'] : [] }) };
  } });
  rt = makeRuntime(dir, {}, { backend }); active.push(rt); vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { maxExecutionsPerRun: limit } }, 'person');
  const owner = rt.agents.create({ name: 'Owner', role: 'Developer', provider: 'claude-code' }, 'person'); rt.agents.create({ name: 'Guest', role: 'Reviewer', provider: 'claude-code' }, 'person');
  rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'approval', instructions: 'Deliver persistence', expectedRevision: 0 }, 'person'); rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'person');
  const sent = await rt.chat.send(project.id, { message: 'Save profile', autonomy: 'approval' }, 'person'); await rt.chat.idle();
  return { rt, backend, project, charged, task: rt.chat.tasks.list(sent.conversation.id)[0]! };
}
describe('project lead resources at real dispatch boundaries', () => {
  it('charges first planning before leaves and never multiplies allowance on decomposition', async () => {
    const { rt, charged, task } = await setup(12);
    expect(charged[0]).toMatchObject({ originalLimit: 12, spent: 1 });
    expect(task.settings.leadBudget).toMatchObject({ originalLimit: 12, spent: 1 });
    expect(rt.workItems.get(task.workItemIds[0]!).dynamicContract?.maxExecutions).toBe(12);
  });
  it('supplies versioned owner context but never grants a guest a mandate', async () => {
    const { backend } = await setup(40, true);
    const owner = backend.calls.find(c => c.prompt.includes('Now write the specification'))!;
    const guest = backend.calls.find(c => c.prompt.includes('asks for your view before writing its specification'))!;
    expect(owner.prompt).toContain('Project lead operating mandate v1'); expect(owner.prompt).toContain('Protect enough capacity to finish and verify');
    expect(guest.prompt).not.toContain('Project lead operating mandate v1'); expect(guest.prompt).not.toContain('PERSISTENT PROJECT MANDATE');
  });
  it('pre-leaf exhaustion persists an actionable wait and human more_runs resumes planning', async () => {
    const { rt, backend, task } = await setup(1, true);
    expect(task.status).toBe('awaiting_unblock'); expect(task.workItemIds).toEqual([]);
    expect(task.question).toMatchObject({ kind: 'unblock', workItemId: null, machineReason: { kind: 'budget_used', max: 1 }, resumePlanning: 'specifying' });
    const calls = backend.calls.length; await rt.chat.idle(); expect(backend.calls).toHaveLength(calls);
    expect(()=>rt.chat.unblock(task.id,'retry','person')).toThrow();
    expect(rt.chat.tasks.get(task.id).settings.leadBudget).toMatchObject({originalLimit:1,granted:0,spent:1});
    rt.chat.unblock(task.id, 'more_runs', 'person'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_start'); expect(rt.chat.tasks.get(task.id).settings.leadBudget?.spent).toBe(2);
  });
  it('unknown quota shares a single slot across projects until previous invocation settles', async () => {
    const rt = makeRuntime(scratchDir()); active.push(rt); rt.settings.update({ 'providers.maxConcurrent': 3 }, 'person');
    const one = await rt.monitor.acquire('codex', new AbortController().signal); let second = false;
    const pending = rt.monitor.acquire('codex', new AbortController().signal).then(release => { second = true; return release; });
    await new Promise(resolve => setTimeout(resolve, 15)); const observed = second; one(); (await pending)(); expect(observed).toBe(false);
  });
});

describe('durable accounting and read-only evidence', () => {
  it('deduplicates reserved dispatch IDs after reopening without clearing uncertain reservations', async () => {
    const { reserveLeadExecution, taskBudget, leadResourceSnapshot } = await import('../src/projectLeadResources.ts');
    const { rt, task } = await setup(12);
    expect(reserveLeadExecution(rt.db, task.id, 'uncertain-dispatch')).toBe('reserved');
    expect(reserveLeadExecution(rt.db, task.id, 'uncertain-dispatch')).toBe('duplicate');
    expect(taskBudget(rt.db, task.id)?.spent).toBe(2);
    const { DatabaseSync } = await import('node:sqlite');
    const location = (rt.db.prepare('PRAGMA database_list').all() as Array<{file:string}>)[0]!.file;
    const other = new DatabaseSync(location);
    expect(reserveLeadExecution(other, task.id, 'uncertain-dispatch')).toBe('duplicate');
    expect(taskBudget(other, task.id)?.spent).toBe(2); other.close();
    const before=rt.events.lastId(); const sql=vi.spyOn(rt.db,'prepare');
    const snapshot=leadResourceSnapshot(rt.db,task.id,rt.monitor);
    expect(snapshot.activeReservations).toContain('uncertain-dispatch');
    expect(snapshot.observedUsage).toMatchObject({inputTokens:null,outputTokens:null,reportedCostUsd:null,billedCostUsd:null});
    expect(snapshot.estimate.remainingWorkCount).toBeNull();
    expect(sql.mock.calls.every(([query])=> !/^(UPDATE|INSERT|DELETE)/.test(query.trim()))).toBe(true); expect(rt.events.lastId()).toBe(before);
  });
  it('legacy tasks keep the original policy but present invalid hard accounting never admits dispatch', async () => {
    const {reserveLeadExecution}=await import('../src/projectLeadResources.ts');
    const {rt,task}=await setup();
    rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget','$.leadScope','$.backlogCoordination') WHERE id=?").run(task.id);
    expect(reserveLeadExecution(rt.db,task.id,'legacy')).toBe('legacy');
    rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.leadBudget',json(?)) WHERE id=?").run(JSON.stringify({version:1,originalLimit:40,granted:0,spent:0,dispatchIds:['lost']}),task.id);
    expect(()=>reserveLeadExecution(rt.db,task.id,'unsafe')).toThrow(/accounting/i);
  });
  it('keeps frozen Dynamic mandates immutable when a human grants additional runs', async () => {
    const {grantLeadExecutions,taskBudget}=await import('../src/projectLeadResources.ts');
    const {rt,task}=await setup(12);
    expect(()=>grantLeadExecutions(rt.db,rt.events,task.id,10,'person')).toThrow();
    expect(taskBudget(rt.db,task.id)?.granted).toBe(0);
  });
  it('stale advisory quota serializes starts but cannot erase an unexpired reported hold', async () => {
    const rt=makeRuntime(scratchDir());active.push(rt);rt.settings.update({'providers.maxConcurrent':3},'person');
    rt.monitor.recordProbe([{provider:'codex',window:'hour',source:'synthetic',observedAt:new Date(Date.now()-600_000).toISOString(),usedPercent:10}]);
    expect(rt.monitor.quotaFreshness('codex')).toMatchObject({freshness:'stale',effectiveConcurrency:1});
    rt.monitor.recordProbe([{provider:'codex',window:'hour',source:'synthetic',observedAt:new Date(Date.now()-550_000).toISOString(),usedPercent:100,resetsAt:new Date(Date.now()+60_000).toISOString()}]);
    expect(rt.monitor.hold('codex')).not.toBeNull();
    expect(rt.monitor.tryAcquire('codex',{leaveFree:0})).toBeNull();
  });
});

describe('comparable observed usage estimates', () => {
  it('does not forecast capacity from quota and requires five exact workload samples for consumption ranges', async () => {
    const {reserveLeadExecution,leadResourceSnapshot}=await import('../src/projectLeadResources.ts');
    const {rt,task}=await setup(30);
    for(let i=0;i<5;i++) {
      const id='sample-'+i; reserveLeadExecution(rt.db,task.id,id);
      rt.events.append({projectId:task.projectId,type:'chat.task_step_finished',actor:'fixture',payload:{dispatchId:id,taskId:task.id,provider:'codex',model:'synthetic',step:'allocation',durationMs:100+i,usage:{inputTokens:10+i,outputTokens:20+i,costUsd:0.01}}});
      const snapshot=leadResourceSnapshot(rt.db,task.id,rt.monitor);
      if(i===3) expect(snapshot.estimate.groups[0]).toMatchObject({sampleCount:4,confidence:'low',inputTokens:null});
      if(i===4) expect(snapshot.estimate.groups[0]).toMatchObject({sampleCount:5,confidence:'observed',inputTokens:{min:10,max:14}});
      expect(snapshot.estimate.remainingWorkCount).toBeNull();
    }
  });
});


describe('protected completion and complete bounded context', () => {
  it('keeps each sibling run bounded by its own run budget and final review reserve without starving siblings', async () => {
    const {rt,task}=await setup(4);
    const {taskBudget}=await import('../src/projectLeadResources.ts');
    const at=new Date().toISOString();
    const children=task.workItemIds.slice(1).map(id=>rt.workItems.get(id));
    for(const [i,item] of children.entries()) rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES (?,?,?,'dynamic','[\"dynamic\"]','blocked','{\"maxExecutions\":2}',0,?,?,?)").run('reserved-run-'+i,item.projectId,item.id,JSON.stringify({...item.dynamicContract,maxExecutions:2}),at,at);
    expect(rt.orchestrator.reserveRecoveryExecution(children[0]!.id,'recovery-once')).toBe(true);
    expect(rt.orchestrator.reserveRecoveryExecution(children[0]!.id,'recovery-once')).toBe(false);
    // Second recovery on children[0] is refused because its own remaining seat is reserved for its final review.
    expect(rt.orchestrator.reserveRecoveryExecution(children[0]!.id,'extra-recovery')).toBe(false);
    // Sibling children[1] has its own 2-seat run budget and is not blocked by children[0].
    expect(rt.orchestrator.reserveRecoveryExecution(children[1]!.id,'sibling-work')).toBe(true);
    expect(taskBudget(rt.db,task.id)).toMatchObject({originalLimit:4,spent:3});
    expect(rt.orchestrator.latestRun(children[0]!.id)?.executionCount).toBe(1);
    expect(rt.orchestrator.latestRun(children[1]!.id)?.executionCount).toBe(1);
  });
  it('summarizes every work status, exposes omitted counts and never creates work or calls a model on reads', async () => {
    const {rt,task,backend}=await setup(40);
    for(let i=0;i<35;i++) {
      const item=rt.workItems.create({projectId:task.projectId,type:'task',title:'Unapproved backlog '+i},'person');
      if(i<3)rt.db.prepare("UPDATE work_items SET state='blocked' WHERE id=?").run(item.id);
    }
    rt.chat.tasks.update(task.id,{status:'specifying'},'person');
    const {projectLeadContext}=await import('../src/projectLeadContext.ts');
    const before=rt.events.lastId(), calls=backend.calls.length;
    const context=await projectLeadContext({db:rt.db,lead:rt.projectLead,agents:rt.agents,providers:rt.providers,monitor:rt.monitor,skills:rt.skills},{taskId:task.id,agentId:task.speakerAgentId,guest:false,decision:'planning'});
    const snapshot=JSON.parse(context.split('\n\n').at(-1)!);
    expect(snapshot.work.counts.blocked).toBe(3);expect(snapshot.work.total).toBe(38);expect(snapshot.work.omitted).toBe(8);expect(snapshot.work.shown).toHaveLength(30);
    expect(snapshot.work.readReference).toContain(task.projectId);expect(rt.events.lastId()).toBe(before);expect(backend.calls).toHaveLength(calls);
  });
});

it('an unrelated stale settings save cannot refund a dispatch reserved after that snapshot', async()=>{
  const {rt,task}=await setup(12);
  const {reserveLeadExecution,taskBudget}=await import('../src/projectLeadResources.ts');
  const oldSettings=structuredClone(task.settings);
  expect(reserveLeadExecution(rt.db,task.id,'concurrent-provider')).toBe('reserved');
  rt.chat.tasks.update(task.id,{settings:{...oldSettings,mergeAtEnd:false}},'person');
  expect(taskBudget(rt.db,task.id)).toMatchObject({spent:2,dispatchIds:expect.arrayContaining(['concurrent-provider'])});
});

it('does not reserve again for an independent reviewer already running in the same phase',async()=>{
  const {rt,task}=await setup(12);const item=rt.workItems.get(task.workItemIds[1]!);const at=new Date().toISOString();
  const reviewer=rt.agents.listForProject(task.projectId).find(a=>a.name==='Guest')!;
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,steps,state,budget,execution_count,created_at,updated_at) VALUES ('review-run',?,?,'small','[\"implementation\"]','{\"implementation\":{\"type\":\"implementation\",\"reviewerCount\":2}}','active','{\"maxExecutions\":12}',1,?,?)").run(task.projectId,item.id,at,at);
  rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at) VALUES ('review-attempt','review-run','implementation',1,'reviewing',?,?)").run(at,at);
  rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES ('first-review',?,'review-run','review-attempt',?,'reviewer','claude-code','read_only','first-review','running',?)").run(task.projectId,reviewer.id,at);
  const {remainingRunVerification}=await import('../src/projectLeadResources.ts');
  expect(remainingRunVerification(rt.db,'review-run','reviewer',false,task.speakerAgentId!)).toBe(0);
});

it('shares unknown-quota admission between actual chats in two different projects',async()=>{
  const dir=scratchDir();const releases:Array<()=>void>=[];
  const backend=new ScriptedBackend({script:req=>new Promise(resolve=>{
    releases.push(()=>resolve({answer:'Read-only reply.'}));
    req.signal.addEventListener('abort',()=>resolve({ok:false,cancelled:true}),{once:true});
  })});
  const rt=makeRuntime(dir,{}, {backend});active.push(rt);
  rt.settings.update({'providers.maxConcurrent':3},'person');
  const first=await rt.projects.register({repoPath:await makeRepo(dir,'first')},'person');
  const second=await rt.projects.register({repoPath:await makeRepo(dir,'second')},'person');
  const agent=rt.agents.create({name:'Shared account',role:'Reviewer',provider:'claude-code'},'person');
  const wait=async(count:number)=>{for(let i=0;i<100&&releases.length<count;i++)await new Promise(resolve=>setTimeout(resolve,10));};
  await rt.chat.send(first.id,{message:'Explain this project',agentId:agent.id},'person');await wait(1);
  await rt.chat.send(second.id,{message:'Explain this project',agentId:agent.id},'person');
  await new Promise(resolve=>setTimeout(resolve,20));const simultaneous=backend.calls.length;
  releases[0]?.();await wait(2);releases[1]?.();await rt.chat.idle();
  expect(simultaneous).toBe(1);expect(backend.calls).toHaveLength(2);
});

describe('sibling completion reservations', () => {
  async function siblings(dynamic: boolean, reviewing: boolean) {
    const {rt,task}=await setup(6);
    const {reserveLeadExecution}=await import('../src/projectLeadResources.ts');
    // Fixed-workflow fixture has no Dynamic root business check; Dynamic keeps that real obligation.
    if (!dynamic) rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.dynamicRootItemId') WHERE id=?").run(task.id);
    const at=new Date().toISOString();
    const reviewer=rt.agents.listForProject(task.projectId).find(a=>a.name==='Guest')!;
    for (const [index,id] of task.workItemIds.slice(1).entries()) {
      const item=rt.workItems.get(id), runId=`sibling-${index}`, attemptId=`attempt-${index}`;
      rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,steps,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES (?,?,?, ?,?,?, 'active','{\"maxExecutions\":6}',?,?,?,?)").run(runId,task.projectId,id,dynamic?'dynamic':'small',JSON.stringify([dynamic?'dynamic':'implementation']),JSON.stringify({implementation:{type:'implementation',reviewerCount:1}}),index===0&&reviewing?2:1,dynamic?JSON.stringify(item.dynamicContract):null,at,at);
      rt.db.prepare('INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at) VALUES (?,?,?,1,?,?,?)').run(attemptId,runId,dynamic?'dynamic':'implementation',index===0&&!reviewing?'executing':'reviewing',at,at);
      const executionId=`sibling-lead-${index}`;
      expect(reserveLeadExecution(rt.db,task.id,executionId)).toBe('reserved');
      rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES (?,?,?,?,?,'lead','claude-code','workspace_write',?,?,?)").run(executionId,task.projectId,runId,attemptId,task.speakerAgentId,`${attemptId}:lead:${task.speakerAgentId}`,index===0&&!reviewing?'running':'succeeded',at);
      if(index===0&&reviewing) {
        expect(reserveLeadExecution(rt.db,task.id,'sibling-review-0')).toBe('reserved');
        rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES ('sibling-review-0',?,'sibling-0','attempt-0',?,'reviewer','claude-code','read_only',?,'running',?)").run(task.projectId,reviewer.id,`attempt-0:reviewer:${reviewer.id}`,at);
      }
    }
    return {rt,task,reviewer,at};
  }

  it.each([false,true])('credits funded sibling leads and in-flight independent reviews (Dynamic: %s)',async dynamic=>{
    const {rt,task,reviewer,at}=await siblings(dynamic,true);
    const {completionReserve,reserveLeadExecution,remainingRunVerification,taskBudget}=await import('../src/projectLeadResources.ts');
    const expected=dynamic?1:0; // Only the Dynamic root's not-yet-started business check remains.
    expect(taskBudget(rt.db,task.id)?.spent).toBe(4);
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(expected);
    expect(reserveLeadExecution(rt.db,task.id,'sibling-review-1',completionReserve(rt.db,task.id,'sibling-1')+remainingRunVerification(rt.db,'sibling-1','reviewer',false,reviewer.id))).toBe('reserved');
    expect(taskBudget(rt.db,task.id)?.spent).toBe(5);
    // A finished review has still paid its seat while the sibling run awaits transition.
    rt.db.prepare("UPDATE executions SET state='succeeded',finished_at=? WHERE id='sibling-review-0'").run(at);
    rt.db.prepare("INSERT INTO reviews (id,attempt_id,execution_id,reviewer_agent_id,provider,verdict,summary,artifact_hash,created_at) VALUES ('sibling-approved','attempt-0','sibling-review-0',?,'claude-code','approved','Verified fixture','fixture',?)").run(reviewer.id,at);
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(expected);
    rt.db.prepare("UPDATE phase_attempts SET state='complete' WHERE id='attempt-0'").run();
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(expected);
  });

  it('does not credit a nested Dynamic consultation as its independent final review',async()=>{
    const {rt,task}=await siblings(true,true);
    const {completionReserve}=await import('../src/projectLeadResources.ts');
    rt.db.prepare("UPDATE executions SET step_key='attempt-0:consult:question:expert' WHERE id='sibling-review-0'").run();
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(2);
  });

  it.each([false,true])('does not lend prior-round funding to a new sibling attempt (Dynamic: %s)',async dynamic=>{
    const {rt,task,at}=await siblings(dynamic,true);
    const {completionReserve}=await import('../src/projectLeadResources.ts');
    rt.db.prepare("UPDATE phase_attempts SET state='complete',selection=json_set(selection,'$.dynamicFinalReview.status','approved') WHERE id='attempt-0'").run();
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at) VALUES ('replacement-attempt','sibling-0',?,2,'queued',?,?)").run(dynamic?'dynamic':'implementation',at,at);
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(2);
  });

  it('reserves the unpaid reviewer but not a sibling lead already executing',async()=>{
    const {rt,task}=await siblings(false,false);
    const {completionReserve}=await import('../src/projectLeadResources.ts');
    expect(completionReserve(rt.db,task.id,'sibling-1')).toBe(1);
  });
});

describe('required named Dynamic reviewer funding', () => {
  it('protects every unpaid named seat on light work and credits each funded seat once', async () => {
    const { rt, task } = await setup(8);
    const { completionReserve, remainingRunVerification, reserveLeadExecution } = await import('../src/projectLeadResources.ts');
    const item = rt.workItems.get(task.workItemIds[1]!);
    const reviewers = ['First required', 'Second required', 'Unrelated expert'].map(name => rt.agents.create({ name, role: 'Reviewer', provider: 'claude-code' }, 'person'));
    const at = new Date().toISOString();
    rt.db.prepare("UPDATE work_items SET allocation_mode='manual', manual_reviewer_ids=?,run_policy=json_set(run_policy,'$.weight','light') WHERE id=?").run(JSON.stringify(reviewers.slice(0, 2).map(a => a.id)), item.id);
    rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES ('named-run',?,?,'dynamic','[\"dynamic\"]','active','{\"maxExecutions\":8}',1,?,?,?)").run(task.projectId, item.id, JSON.stringify(item.dynamicContract), at, at);
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at) VALUES ('named-attempt','named-run','dynamic',1,'reviewing',?,?)").run(at, at);
    // Two named checks remain even for light work, plus the root business check.
    expect(completionReserve(rt.db, task.id)).toBe(3);
    expect(remainingRunVerification(rt.db, 'named-run', 'lead', false)).toBe(2);
    expect(remainingRunVerification(rt.db, 'named-run', 'reviewer', false, reviewers[0]!.id)).toBe(1);
    expect(remainingRunVerification(rt.db, 'named-run', 'reviewer', true, reviewers[0]!.id)).toBe(2);
    for (const [index, reviewer] of [reviewers[2]!, reviewers[0]!].entries()) {
      const dispatchId = `named-review-${index}`;
      expect(reserveLeadExecution(rt.db, task.id, dispatchId)).toBe('reserved');
      rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES (?,?,'named-run','named-attempt',?,'reviewer','claude-code','read_only',?,'running',?)").run(dispatchId, task.projectId, reviewer.id, `named-attempt:reviewer:${reviewer.id}`, at);
    }
    // An unrelated expert does not pay either named seat; an in-flight named review pays its own.
    expect(completionReserve(rt.db, task.id)).toBe(2);
    expect(remainingRunVerification(rt.db, 'named-run', 'reviewer', false, reviewers[1]!.id)).toBe(0);
    rt.db.prepare("INSERT INTO reviews (id,attempt_id,execution_id,reviewer_agent_id,provider,verdict,summary,artifact_hash,created_at) VALUES ('named-approved','named-attempt','named-review-1',?,'claude-code','approved','Verified fixture','fixture',?)").run(reviewers[0]!.id, at);
    expect(completionReserve(rt.db, task.id)).toBe(2);
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,created_at,updated_at) VALUES ('named-next','named-run','dynamic',2,'queued',?,?)").run(at, at);
    expect(completionReserve(rt.db, task.id)).toBe(3);
  });
});


it.each(['Hub','Roadmap'] as const)('fails closed when a known-new %s task loses accounting before descendant recovery', async origin=>{
  const {rt,task:hub,project,backend}=await setup(20);
  let task=hub;
  if(origin==='Roadmap') {
    const part=rt.roadmap.createItem({projectId:project.id,parentId:null,title:'Save profile',description:'Persistent profile',committed:true},'person');
    rt.roadmap.addCriterion(project.id,part.id,'Survives reload','person');
    const started=rt.chat.startRoadmapTask(project.id,part.id,{},'person');
    if(!('started' in started))throw new Error('Expected explicit Roadmap start');
    await rt.chat.idle();task=rt.chat.tasks.get(started.started.taskId);
  }
  expect(task.settings.leadScope).toBeDefined();
  expect(task.settings.leadBudget?.spent).toBeGreaterThan(0);
  const {leadTaskForWorkItem,reserveLeadExecution,grantLeadExecutions}=await import('../src/projectLeadResources.ts');
  const item=rt.workItems.get(task.workItemIds[1]!);const at=new Date().toISOString();
  // Keep only the ancestor membership: descendant resolution must still enforce this allowance.
  rt.chat.tasks.update(task.id,{workItemIds:[task.workItemIds[0]!]},'fixture');
  expect(leadTaskForWorkItem(rt.db,item.id)).toBe(task.id);
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at) VALUES (?,?,?,'dynamic','[\"dynamic\"]','blocked','{\"maxExecutions\":20}',0,?,?,?)").run('missing-'+origin,project.id,item.id,JSON.stringify(item.dynamicContract),at,at);
  rt.db.prepare("UPDATE chat_tasks SET settings=json_remove(settings,'$.leadBudget') WHERE id=?").run(task.id);
  const before=backend.calls.length;
  expect(()=>reserveLeadExecution(rt.db,task.id,'later-planning')).toThrow(/accounting/i);
  expect(()=>rt.orchestrator.reserveRecoveryExecution(item.id,'descendant-recovery')).toThrow(/accounting/i);
  expect(()=>grantLeadExecutions(rt.db,rt.events,task.id,10,'person')).toThrow(/accounting/i);
  expect(rt.orchestrator.latestRun(item.id)?.executionCount).toBe(0);
  expect(rt.chat.tasks.get(task.id).settings.leadBudget).toBeUndefined();
  expect(backend.calls).toHaveLength(before);
});

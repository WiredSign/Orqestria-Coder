import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as module from '../src/workflow/expertMcp.ts';
import { recordHubDecisions, recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import type { ExecuteExpertInput, ExecuteExpertResult, ExpertConsultRecord, ExpertRunScope } from '../src/workflow/expertMcp.ts';
import { openDatabase, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { AgentRegistry, type Agent } from '../src/agents.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';

let db: Db; let knowledge: KnowledgeStore; let lead: Agent; let expert: Agent;
let broker: module.ExpertAgentBroker;
let scope: ExpertRunScope; let requests: ExecuteExpertInput[]; let execute: (input: ExecuteExpertInput) => Promise<ExecuteExpertResult>;
const item = { id: 'item', projectId: 'project', parentId: null, type: 'task' as const, title: 'Persist notes', description: 'Save notes on reload', acceptance: ['Saved notes survive reload'] };
const contract = { settings: { ownRules: '', maxRoundsPerQuestion: 2, consultsByWeight: { light: 1, normal: 3, heavy: 5 }, reserveShare: 0.2 }, revision: 1, rootItemId: item.id, maxExecutions: 12, maxConsults: 3, coordinatorAgentId: null, coordinatorRevision: null, plannedItemIds: [item.id], reserveLimit: 0 };
beforeEach(() => {
  db = openDatabase(':memory:');
  // The integration owner adds these columns. Keep this fixture usable during parallel implementation.
  for (const table of ['work_items', 'runs']) if (!(db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name: string}>).some(column => column.name === 'dynamic_contract')) db.exec(`ALTER TABLE ${table} ADD COLUMN dynamic_contract TEXT`);
  const events = new EventStore(db); knowledge = new KnowledgeStore(db, events); const agents = new AgentRegistry(db, events);
  lead = agents.create({ name: 'Lead', role: 'Developer', provider: 'codex' }, 'test');
  expert = agents.create({ name: 'Expert', role: 'Reviewer', provider: 'codex' }, 'test');
  db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at) VALUES('project','Project','/repo','main','now','now')").run();
  db.prepare("INSERT INTO work_items(id,project_id,type,title,priority,state,description,acceptance,template,dynamic_contract,created_at,updated_at) VALUES(?,?,'task',?,'medium','running',?,?,'dynamic',?,'now','now')").run(item.id,item.projectId,item.title,item.description,JSON.stringify(item.acceptance),JSON.stringify(contract));
  db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,lead_agent_id,dynamic_contract,created_at,updated_at) VALUES('run',? ,?,'dynamic','[\"dynamic\",\"testing\"]','active',?,?,'now','now')").run(item.projectId,item.id,lead.id,JSON.stringify(contract));
  db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES('attempt','run','dynamic',1,'executing',?,'now','now')").run(lead.id);
  db.prepare("INSERT INTO executions(id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES('lead-execution','project','run','attempt',?,'lead','codex','workspace_write','lead','running','now')").run(lead.id);
  requests = []; execute = async () => ({ answer: 'Use a transaction around the write.', durationMs: 7 });
  scope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, expert: { runId: 'run', attemptId: 'attempt', role: 'lead', host: true, taskFingerprint: roadmapTaskFingerprint(item) } };
  configure();
});
afterEach(() => { broker?.close(); db.close(); });
const configure = (options: { expertTimeoutMs?: number; tokenTtlMs?: number; now?: () => number } = {}) => {
  broker?.close(); broker = new module.ExpertAgentBroker({ db, knowledge, executeExpert: input => { requests.push(input); return execute(input); }, ...options }); broker.listening(4317);
};
const access = () => { const grant = broker.runAccess(lead,item.projectId,'/repo',scope)!; const token = grant.codex.env![module.EXPERT_RUN_TOKEN_ENV]!; return {grant, token, ctx: broker.contextFor(token)!}; };
/** Two ways the person can answer an owner question, as the lead writes them. */
const CHOICES = [{ label: 'Yes, use the free pack', means: 'The team adds it and goes on', recommend: 'Its licence allows a commercial game' }, { label: 'No, our own drawings', means: 'Simpler art, a little slower' }];
const MATTERS = 'A wrong licence could force the game off the store later.';
const ask = (patch: Record<string, unknown> = {}) => ({ agent: expert.id, role: 'opinion', class: 'technical', question: 'How should the write remain atomic?', questionId: 'atomic-write', ...(patch.class === 'owner' ? { matters: MATTERS } : {}), ...patch });
const consults = () => (db.prepare('SELECT selection FROM phase_attempts ORDER BY rowid').all() as Array<{selection:string}>).flatMap(row => (JSON.parse(row.selection).dynamicConsults ?? []) as ExpertConsultRecord[]);
const deferred = () => { let resolve!: (value: ExecuteExpertResult) => void; const promise = new Promise<ExecuteExpertResult>(done => { resolve = done; }); return {promise,resolve}; };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const setCap = (maxConsults: number) => { const value=JSON.stringify({...contract,maxConsults}); db.prepare('UPDATE work_items SET dynamic_contract=?').run(value); db.prepare('UPDATE runs SET dynamic_contract=?').run(value); };
const nextRun = () => {
  db.prepare("UPDATE executions SET state='succeeded'").run(); db.prepare("UPDATE runs SET state='failed'").run();
  db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,lead_agent_id,dynamic_contract,created_at,updated_at) VALUES('run-2','project','item','dynamic','[\"dynamic\",\"testing\"]','active',?,?,'later','later')").run(lead.id,JSON.stringify(contract));
  db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES('attempt-2','run-2','dynamic',1,'executing',?,'later','later')").run(lead.id);
  db.prepare("INSERT INTO executions(id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES('lead-execution-2','project','run-2','attempt-2',?,'lead','codex','workspace_write','lead-2','running','later')").run(lead.id);
  scope.expert = {...scope.expert!,runId:'run-2',attemptId:'attempt-2'};
};

describe('Dynamic expert capability', () => {
  it.each(['helper_tail', 'backend_tail'] as const)('does not expose a truncated native tool argument as a diagnostic: %s', boundary => {
    const tool = JSON.stringify({ event: 'step_update', step_update: { command: 'argument '.repeat(13000) + 'python3 -c print(42)' } });
    const terminal = JSON.stringify({ event: 'result', result: { message: 'The command capability was denied.', denied_actions: [{ action: 'command', display_name: 'Bash' }] } });
    const complete = `${tool}\n${terminal}\nheadless permission diagnostic`;
    const log = boundary === 'backend_tail' ? complete.slice(-64 * 1024) : complete;
    const failure = module.expertExecutionFailure({ log, stderr: 'headless permission diagnostic', errorClass: 'permission_denied', exitCode: 0, timedOut: false, cancelled: false });
    expect(failure.diagnostic).not.toContain('python3 -c print(42)');
    expect(failure.diagnostic).not.toContain('argument argument');
    expect(failure.diagnostic).toContain('The command capability was denied.');
    expect(failure.diagnostic).toContain('headless permission diagnostic');
    expect(failure.diagnostic.length).toBeLessThanOrEqual(4000);
    expect(failure.deniedCapabilities).toEqual([{ action: 'command', displayName: 'Bash' }]);
  });
  it('preserves a short single-line diagnostic from the separate native stderr stream', () => {
    const result = { log: 'XML reader is unavailable', stderr: 'XML reader is unavailable', errorClass: 'unknown' as const, exitCode: 127, timedOut: false, cancelled: false };
    expect(module.expertExecutionFailure(result).diagnostic).toBe('XML reader is unavailable');
  });

  it('offers a scoped expert answer to the active writing lead and persists the consumed round', async () => {
    const grant = broker?.runAccess(lead, item.projectId, '/repo', { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, expert: { runId: 'run', attemptId: 'attempt', role: 'lead', host: true, taskFingerprint: roadmapTaskFingerprint(item) } });
    expect(grant?.server.tools).toEqual(['ask_expert', 'expert_answer']);
    const ctx = broker!.contextFor(grant!.codex.env![module.EXPERT_RUN_TOKEN_ENV]!)!;
    expect(await broker!.call(ctx, 'ask_expert', { agent: expert.id, role: 'opinion', class: 'technical', question: 'How should the write remain atomic?', questionId: 'atomic-write' })).toMatchObject({ answer: 'Use a transaction around the write.', agent: 'Expert', round: 1, roundsLeft: 1 });
    const row = db.prepare("SELECT selection FROM phase_attempts WHERE id='attempt'").get() as {selection: string};
    expect(JSON.parse(row.selection)).toMatchObject({ dynamicConsults: [{ expertAgentId: expert.id, questionId: 'atomic-write', round: 1, outcome: 'answered', durationMs: 7 }] });
  });

  it('grants antigravity leads a Bearer HTTP server with turnTimeoutSec scaling and consults non-design teammates', async () => {
    const events = new EventStore(db);
    const agents = new AgentRegistry(db, events);
    const agyLead = agents.create({ name: 'AgyLead', role: 'Developer', provider: 'antigravity' }, 'test');
    const securityExpert = agents.create({ name: 'SecAuditor', role: 'Security auditor', provider: 'codex' }, 'test');
    db.prepare('UPDATE runs SET lead_agent_id=? WHERE id=?').run(agyLead.id, 'run');
    db.prepare('UPDATE phase_attempts SET lead_agent_id=? WHERE id=?').run(agyLead.id, 'attempt');
    db.prepare("UPDATE executions SET agent_id=?, provider='antigravity' WHERE id='lead-execution'").run(agyLead.id);

    const defaultGrant = broker.runAccess(agyLead, item.projectId, '/repo', scope);
    expect(defaultGrant).not.toBeNull();
    const serverEntry = defaultGrant!.antigravity.servers[module.EXPERT_MCP_NAME];
    expect(serverEntry).toMatchObject({
      definition: {
        serverUrl: `http://127.0.0.1:4317${module.EXPERT_MCP_PATH}`,
        headers: { Authorization: expect.stringMatching(/^Bearer \S+$/) },
      },
      tools: ['ask_expert', 'expert_answer'],
    });
    expect(defaultGrant!.turnTimeoutSec).toBe(1260);
    const bearer = 'serverUrl' in serverEntry!.definition ? serverEntry!.definition.headers?.Authorization ?? '' : '';
    const token = bearer.slice('Bearer '.length);
    const ctx = broker.contextFor(token)!;
    expect(ctx).not.toBeNull();
    expect(await broker.call(ctx, 'ask_expert', {
      agent: securityExpert.id,
      role: 'opinion',
      class: 'technical',
      question: 'Does this file write require O_NOFOLLOW to reject symlink traversal?',
      questionId: 'symlink-safety',
    })).toMatchObject({ answer: 'Use a transaction around the write.', agent: 'SecAuditor', round: 1 });

    configure({ expertTimeoutMs: 30_000 });
    const scaledGrant = broker.runAccess(agyLead, item.projectId, '/repo', scope);
    expect(scaledGrant?.turnTimeoutSec).toBe(90);
  });
});

describe('a direction question to the person', () => {
  // 2026-12-17: an Excel check nobody on the machine could run went to the person as a direction decision. A field away
  // from it: a seismic sensor log whose calibration rig is not on the machine.
  const direction = () => ask({ class: 'owner', ownerField: 'direction', question: 'The calibration rig is not here. How should the sensor log be verified?', questionId: 'sensor-log-check', choices: CHOICES });
  it('sends the lead back to the class rule once before the run waits for the person', async () => {
    const {ctx} = access();
    const first = await broker.call(ctx, 'ask_expert', direction());
    expect(first).toMatchObject({ answer: null, questionId: 'sensor-log-check' });
    expect(first.toPerson).toBeUndefined();
    expect(first.instruction).toContain('technical_direction');
    const row = () => JSON.parse((db.prepare("SELECT selection FROM phase_attempts WHERE id='attempt'").get() as {selection:string}).selection);
    expect(row().dynamicOwnerQuestion).toBeUndefined();
    expect(await broker.call(ctx, 'ask_expert', direction())).toMatchObject({ toPerson: true });
    expect(row().dynamicOwnerQuestion).toMatchObject({ ownerField: 'direction', questionId: 'sensor-log-check' });
  });
  it('files a question of a concrete business field at once', async () => {
    expect(await broker.call(access().ctx, 'ask_expert', ask({ class: 'owner', ownerField: 'money', choices: CHOICES }))).toMatchObject({ toPerson: true });
  });
});

describe('background consultation', () => {
  it('returns at once while the expert works, then hands the answer over on expert_answer', async () => {
    const pending = deferred(); execute = () => pending.promise;
    const {ctx} = access();
    const started = await broker.call(ctx, 'ask_expert', ask({ background: true }));
    expect(started).toMatchObject({ answer: null, pending: true, agent: 'Expert', round: 1 });
    expect(consults()).toMatchObject([{ outcome: 'running' }]);
    const collected = broker.call(ctx, 'expert_answer', { consultId: started.consultId });
    pending.resolve({ answer: 'Write to a temp file, then rename.', durationMs: 3 });
    expect(await collected).toMatchObject({ answer: 'Write to a temp file, then rename.', agent: 'Expert', round: 1 });
    expect(consults()).toMatchObject([{ outcome: 'answered', answer: 'Write to a temp file, then rename.' }]);
    // Collected once, it stays readable from the record.
    expect(await broker.call(ctx, 'expert_answer', { consultId: started.consultId })).toMatchObject({ answer: 'Write to a temp file, then rename.' });
  });
  it('cancels a background consultation the lead never collected when its session ends', async () => {
    const pending = deferred(); execute = () => pending.promise;
    const {ctx, grant} = access();
    await broker.call(ctx, 'ask_expert', ask({ background: true }));
    grant.release(); await settle();
    expect(consults()).toMatchObject([{ outcome: 'cancelled' }]);
    pending.resolve({ answer: 'late', durationMs: 1 }); await settle();
    expect(consults()).toMatchObject([{ outcome: 'cancelled', answer: null }]);
  });
  it('runs consultations on different questions in parallel and keeps a follow-up behind its running round', async () => {
    const first = deferred(), second = deferred(); const queue = [first.promise, second.promise]; execute = () => queue.shift()!;
    setCap(5);
    const {ctx} = access();
    const a = await broker.call(ctx, 'ask_expert', ask({ background: true }));
    const b = await broker.call(ctx, 'ask_expert', ask({ background: true, question: 'Which index keeps lookups fast?', questionId: 'lookup-index' }));
    expect(requests).toHaveLength(2);
    await expect(broker.call(ctx, 'ask_expert', ask({ question: 'And what about fsync?' }))).rejects.toMatchObject({ code: 'conflict' });
    second.resolve({ answer: 'An index on note id.', durationMs: 1 }); first.resolve({ answer: 'Rename atomically.', durationMs: 1 });
    expect(await broker.call(ctx, 'expert_answer', { consultId: b.consultId })).toMatchObject({ answer: 'An index on note id.' });
    expect(await broker.call(ctx, 'expert_answer', { consultId: a.consultId })).toMatchObject({ answer: 'Rename atomically.' });
  });
  it('lends the lead slot to one consultation at a time, only while the lead waits on it', async () => {
    const first = deferred(), second = deferred(); const queue = [first.promise, second.promise]; execute = () => queue.shift()!;
    setCap(5);
    const {ctx} = access();
    const a = await broker.call(ctx, 'ask_expert', ask({ background: true }));
    const b = await broker.call(ctx, 'ask_expert', ask({ background: true, question: 'Which index keeps lookups fast?', questionId: 'lookup-index' }));
    const [loanA, loanB] = requests.map(request => request.leadWaits!) as [AbortSignal, AbortSignal];
    expect([loanA.aborted, loanB.aborted]).toEqual([false, false]);
    const waitA = broker.call(ctx, 'expert_answer', { consultId: a.consultId }), waitB = broker.call(ctx, 'expert_answer', { consultId: b.consultId });
    await settle();
    expect([loanA.aborted, loanB.aborted]).toEqual([true, false]);
    first.resolve({ answer: 'Rename atomically.', durationMs: 1 }); await waitA; await settle();
    expect(loanB.aborted).toBe(true);
    second.resolve({ answer: 'An index on note id.', durationMs: 1 }); await waitB;
  });
  it('lends the waiting lead its slot at once for an ordinary question', async () => {
    const {ctx} = access();
    await broker.call(ctx, 'ask_expert', ask());
    expect(requests[0]?.leadWaits?.aborted).toBe(true);
  });
  it('refuses a consultation id of another attempt', async () => {
    const {ctx} = access();
    await expect(broker.call(ctx, 'expert_answer', { consultId: 'not-mine' })).rejects.toMatchObject({ code: 'validation_error' });
  });
});

describe('durable expert limits and owner decisions', () => {
  // The Codex branch first clarified such a question with the lead and sent a repeat to the person; the owner's
  // 2026-12-09 decision keeps the declared class: the teammate answers and the lead gets a caution.
  it.each([
    ['Verify the database migration; do not delete data.', 'data'],
    ['Audit the security checks; do not bypass authentication.', 'access'],
  ])('consults a technical question that only names a prohibition, with a caution: %s', async (question, category) => {
    const {ctx} = access();
    const first = await broker.call(ctx, 'ask_expert', ask({question, questionId:'review-intent'}));
    expect(first).toMatchObject({answer:'Use a transaction around the write.', round:1, caution:expect.arrayContaining([category])});
    expect(first.toPerson).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
  it('keeps a technical question with owner wording off the person across broker restart and MCP/fallback', async () => {
    const input=ask({question:'Should we delete data?',questionId:'review-intent'});
    const asked = await broker.call(access().ctx,'ask_expert',input);
    expect(asked.toPerson).toBeUndefined();
    expect(asked.caution).toEqual(['data']);
    configure();
    db.prepare("UPDATE executions SET state='succeeded' WHERE id='lead-execution'").run();
    const reply=broker.fallbackQuestion({projectId:item.projectId,workItemId:item.id,runId:'run',attemptId:'attempt',leadAgentId:lead.id,leadExecutionId:'lead-execution',taskFingerprint:roadmapTaskFingerprint(item),host:true},input);
    expect(reply.toPerson).toBeUndefined();
    expect(reply.caution).toEqual(['data']);
  });
  it('keeps the frozen question and item caps despite settings edits and changed question IDs', async () => {
    const {ctx} = access();
    db.prepare('UPDATE projects SET settings=?').run(JSON.stringify({dynamicWorkflow:{maxRoundsPerQuestion:99,consultsByWeight:{normal:99}}}));
    await broker.call(ctx,'ask_expert',ask());
    await broker.call(ctx,'ask_expert',ask({question: '  HOW should the write remain   atomic?  ', questionId: undefined}));
    expect(await broker.call(ctx,'ask_expert',ask({questionId:'renamed-question'}))).toMatchObject({answer:null,decideNow:true,round:2,roundsLeft:0});
    await broker.call(ctx,'ask_expert',ask({question:'How should notes be sorted?',questionId:'sort-notes'}));
    expect(await broker.call(ctx,'ask_expert',ask({question:'Which parser should we use?',questionId:'choose-parser'}))).toMatchObject({answer:null,decideNow:true,roundsLeft:0});
    expect(consults()).toHaveLength(3); expect(requests).toHaveLength(3);
  });
  it('records bounded deduplicated cap identities without treating them as decisions', async () => {
    setCap(0); const {ctx} = access();
    await broker.call(ctx,'ask_expert',ask()); await broker.call(ctx,'ask_expert',ask());
    const read = () => JSON.parse((db.prepare("SELECT selection FROM phase_attempts WHERE id='attempt'").get() as {selection:string}).selection);
    expect(read().dynamicCapQuestions).toMatchObject([{questionId:'atomic-write',questionFingerprint:module.expertQuestionFingerprint('How should the write remain atomic?'),at:expect.any(String)}]);
    expect(read().dynamicCapQuestions).toHaveLength(1);
    expect(JSON.stringify(read().dynamicCapQuestions)).not.toContain('How should');
    for (let i=0;i<140;i++) await broker.call(ctx,'ask_expert',ask({questionId:`distinct-question-${i}`,question:`Which existing implementation variant ${i} applies?`}));
    expect(read().dynamicCapQuestions).toHaveLength(128);
    expect(requests).toHaveLength(0);
  });
  it('routes owner wording before reusing a prior autonomous technical ledger decision', async () => {
    setCap(0);
    recordHubDecisions(knowledge,{projectId:'project',conversationId:'conversation',title:'Storage',decidedBy:'Lead',decisions:[{questionId:'storage-cost',class:'technical_direction',choice:'Use an extra paid storage subscription.',why:'Previously assumed convenient',basis:'assumed',reversible:true}]});
    // The lead's declared class decides; owner wording only adds a caution the lead acts on (owner, 2026-12-09).
    const result = await broker.call(access().ctx,'ask_expert',ask({questionId:'storage-cost',question:'Should we buy a new paid subscription for storage?'}));
    expect(result).toMatchObject({answer:null,decideNow:true,caution:['money']});
    expect(result.toPerson).toBeUndefined();
    expect(result.instruction).toContain('ask again with class owner');
    expect(requests).toHaveLength(0);
  });
  it('lets a teammate answer a technical review whose text only mentions reserved words, with a caution for the lead', async () => {
    // Seen live 2026-12-09: a review request listing excluded features ("… üzenetküldés, adattörlés") went to the person.
    const result = await broker.call(access().ctx,'ask_expert',ask({questionId:'first-version-review',question:'Vizsgáld felül az első verziót. Ellenőrizd a kizárt funkciók hiányát (bejelentkezés, publikálás, adattörlés).'}));
    expect(result).toMatchObject({answer:'Use a transaction around the write.',caution:['data']});
    expect(result.toPerson).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
  it('does not replenish consumed consultations on a new run of the same item', async () => {
    const first = access(); await broker.call(first.ctx,'ask_expert',ask()); await broker.call(first.ctx,'ask_expert',ask());
    nextRun(); const second = access();
    expect(await broker.call(second.ctx,'ask_expert',ask())).toMatchObject({decideNow:true,round:2});
    await broker.call(second.ctx,'ask_expert',ask({question:'How should notes be sorted?',questionId:'sort-notes'}));
    expect(await broker.call(second.ctx,'ask_expert',ask({question:'Which parser?',questionId:'parser-choice'}))).toMatchObject({decideNow:true});
    expect(consults()).toHaveLength(3);
  });
  it('counts unsuccessful and thrown executions and never returns an error as an answer', async () => {
    const {ctx} = access(); execute = async () => ({answer:'Untrustworthy partial answer',error:'Synthetic expert failure',durationMs:4});
    expect(await broker.call(ctx,'ask_expert',ask())).toMatchObject({answer:null,error:'Synthetic expert failure',round:1});
    execute = async () => { throw new Error('PRIVATE backend detail'); };
    const second = await broker.call(ctx,'ask_expert',ask()); expect(second.answer).toBeNull(); expect(second.error).not.toContain('PRIVATE');
    expect(await broker.call(ctx,'ask_expert',ask())).toMatchObject({decideNow:true});
    expect(consults().map(row=>row.outcome)).toEqual(['failed','failed']);
  });
  it('keeps host failure details for a deferred expert without granting a new round or replacing its outcome', () => {
    const scope = { projectId: 'project', workItemId: 'item', runId: 'run', attemptId: 'attempt', leadAgentId: lead.id, leadExecutionId: 'lead-execution', taskFingerprint: roadmapTaskFingerprint(item), host: true as const };
    const deferred = broker.fallbackQuestion(scope, ask());
    const failure = { errorClass: 'unknown', exitCode: 127, diagnostic: 'XML reader unavailable' };
    const result = { answer: null, error: 'Expert failed', failure, durationMs: 2 };
    expect(broker.finishFallback({ ...scope, consultId: deferred.consultId! }, result)).toBe(true);
    expect(consults()).toMatchObject([{ outcome: 'failed', failure }]);
    expect(broker.finishFallback({ ...scope, consultId: deferred.consultId! }, { answer: 'late answer', durationMs: 3 })).toBe(true);
    expect(consults()).toMatchObject([{ outcome: 'failed', failure }]);
  });
  it('answers a decided project question without executing or consuming a consultation', async () => {
    recordHubDecisions(knowledge,{projectId:'project',conversationId:'conversation',title:'Notes',decidedBy:'person',fromPerson:true,decisions:[{questionId:'atomic-write',class:'technical_direction',choice:'Keep all writes in one transaction.',why:'Atomic writes',basis:'person',reversible:true}]});
    expect(await broker.call(access().ctx,'ask_expert',ask())).toMatchObject({decided:true,answer:'Keep all writes in one transaction.',round:0});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
  });
  it('records an owner question for the parent to block without asking an expert', async () => {
    expect(await broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'scope',choices:CHOICES}))).toMatchObject({answer:null,toPerson:true});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
    const row = db.prepare("SELECT selection FROM phase_attempts WHERE id='attempt'").get() as {selection:string};
    expect(JSON.parse(row.selection)).toMatchObject({dynamicOwnerQuestion:{questionId:'atomic-write',question:'How should the write remain atomic?'}});
  });
  it('keeps the teammate and the business field the lead named on an owner question', async () => {
    await broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'money',choices:CHOICES}));
    const row = db.prepare("SELECT selection FROM phase_attempts WHERE id='attempt'").get() as {selection:string};
    expect(JSON.parse(row.selection).dynamicOwnerQuestion).toMatchObject({agent:expert.name,class:'owner',ownerField:'money',matters:MATTERS,choices:CHOICES});
  });
  it.each([undefined, CHOICES.slice(0,1), [...CHOICES,...CHOICES]])('refuses an owner question without two or three choices written for the person (%j)', async choices => {
    await expect(broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'legal',...(choices ? {choices} : {})}))).rejects.toMatchObject({code:'validation_error'});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
  });
  // 2026-12-18: a card starred its first answer though the lead had recommended none, and said nothing of what was at stake.
  it('refuses an owner question that does not say why the decision matters to the person', async () => {
    await expect(broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'legal',choices:CHOICES,matters:undefined}))).rejects.toMatchObject({code:'validation_error'});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
  });
  it.each([['none', CHOICES.map(({ recommend: _, ...choice }) => choice)], ['two', CHOICES.map(choice => ({ ...choice, recommend: 'Because' }))]])('refuses an owner question when %s of its answers is the one the lead would take', async (_, choices) => {
    await expect(broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'legal',choices}))).rejects.toMatchObject({code:'validation_error'});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
  });
  it('refuses a business field outside the owner\'s list', async () => {
    await expect(broker.call(access().ctx,'ask_expert',ask({class:'owner',ownerField:'design'}))).rejects.toThrow();
  });
  it('refuses an owner question that names no business field', async () => {
    await expect(broker.call(access().ctx,'ask_expert',ask({class:'owner'}))).rejects.toMatchObject({code:'validation_error'});
    expect(consults()).toEqual([]); expect(requests).toEqual([]);
  });
  it.each(['Should we pay for a new monthly subscription?','Törölhetjük a személyes adatokat?','Dürfen wir personenbezogene Daten löschen?'])('gives a technical question with reserved wording back to the lead with a caution at the cap: %s', async question => {
    setCap(1); const {ctx} = access(); await broker.call(ctx,'ask_expert',ask());
    const result = await broker.call(ctx,'ask_expert',ask({question,questionId:'owner-decision'}));
    expect(result).toMatchObject({answer:null,decideNow:true,caution:expect.any(Array)});
    expect(result.toPerson).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
  it('consumes fallback questions in the same ledger exactly once per parent execution', async () => {
    db.prepare("UPDATE executions SET state='succeeded' WHERE id='lead-execution'").run();
    const binding = {projectId:'project',workItemId:'item',runId:'run',attemptId:'attempt',leadAgentId:lead.id,leadExecutionId:'lead-execution',taskFingerprint:roadmapTaskFingerprint(item),host:true as const};
    const first = broker.fallbackQuestion(binding,ask());
    expect(first).toMatchObject({answer:null,pending:true,round:1,roundsLeft:1});
    expect(broker.fallbackQuestion(binding,ask())).toEqual(first);
    expect(consults()).toMatchObject([{source:'fallback',outcome:'deferred',round:1}]);
    nextRun(); const {ctx} = access();
    await expect(broker.call(ctx,'ask_expert',ask())).resolves.toMatchObject({round:2,roundsLeft:0});
  });
});

describe('expert cancellation and live authority', () => {
  it('permits only one in-flight consult even through a second token for the same parent', async () => {
    const delayed = deferred(); execute = () => delayed.promise;
    const first = broker.call(access().ctx,'ask_expert',ask());
    await expect(broker.call(access().ctx,'ask_expert',ask({questionId:'another-question'}))).rejects.toMatchObject({code:'conflict'});
    expect(consults()).toHaveLength(1);
    delayed.resolve({answer:'Expert answer',durationMs:8}); expect(await first).toMatchObject({answer:'Expert answer'});
  });
  it('returns a timeout but retains the consultation lease until its callback actually settles', async () => {
    configure({expertTimeoutMs:15}); const delayed = deferred(); execute = () => delayed.promise; const {ctx} = access();
    const first = await broker.call(ctx,'ask_expert',ask());
    expect(first).toMatchObject({answer:null,round:1}); expect(first.error).toBeTruthy(); expect(requests[0]!.signal.aborted).toBe(true);
    expect(consults()).toMatchObject([{outcome:'timed_out'}]);
    await expect(broker.call(ctx,'ask_expert',ask())).rejects.toMatchObject({code:'conflict'});
    delayed.resolve({answer:'Late answer must not become success',durationMs:50,executionIds:['expert-execution']}); await settle();
    expect(consults()).toMatchObject([{outcome:'timed_out',answer:null,executionIds:['expert-execution']}]);
    execute = async () => ({answer:'Next bounded round',durationMs:1}); expect(await broker.call(ctx,'ask_expert',ask())).toMatchObject({round:2});
  });
  it('aborts on request disconnect and retains the lease while the child is still exiting', async () => {
    const delayed = deferred(); execute = () => delayed.promise; const {ctx} = access(); const request = new AbortController();
    const pending = broker.call(ctx,'ask_expert',ask(),{signal:request.signal}); request.abort();
    expect(await pending).toMatchObject({answer:null}); expect(requests[0]!.signal.aborted).toBe(true); expect(consults()).toMatchObject([{outcome:'cancelled'}]);
    await expect(broker.call(ctx,'ask_expert',ask())).rejects.toMatchObject({code:'conflict'});
    delayed.resolve({answer:null,durationMs:3}); await settle();
  });
  it('honours MCP notifications/cancelled for the matching request only', async () => {
    const delayed = deferred(); execute = () => delayed.promise; const {ctx} = access();
    const pending = broker.handle(ctx,{jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'ask_expert',arguments:ask()}});
    await broker.handle(ctx,{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:8}}); expect(requests[0]!.signal.aborted).toBe(false);
    await broker.handle(ctx,{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:7}});
    expect(await pending).toMatchObject({result:{structuredContent:{answer:null}}}); expect(requests[0]!.signal.aborted).toBe(true);
    delayed.resolve({answer:null,durationMs:2}); await settle();
  });
  it('discards an answer after task scope changed while the expert was running', async () => {
    const delayed = deferred(); execute = () => delayed.promise; const {ctx} = access(); const pending = broker.call(ctx,'ask_expert',ask());
    db.prepare("UPDATE work_items SET description='Changed acceptance scope'").run(); delayed.resolve({answer:'Stale answer',durationMs:4});
    await expect(pending).rejects.toMatchObject({code:'unauthorized'}); expect(consults()).toMatchObject([{outcome:'cancelled',answer:null}]);
  });
  it('cancels the child on capability release and refuses the saved context', async () => {
    const delayed = deferred(); execute = () => delayed.promise; const {grant,ctx,token} = access();
    const pending = broker.call(ctx,'ask_expert',ask()); const rejected = expect(pending).rejects.toMatchObject({code:'unauthorized'}); grant.release();
    expect(requests[0]!.signal.aborted).toBe(true); expect(broker.contextFor(token)).toBeNull(); await rejected;
    delayed.resolve({answer:null,durationMs:1}); await settle();
  });
  it('recovers orphaned running records as interrupted without returning their rounds', async () => {
    const {ctx} = access(); await broker.call(ctx,'ask_expert',ask()); await broker.call(ctx,'ask_expert',ask());
    const rows = consults().map(row=>({...row,outcome:'running',answer:undefined})); db.prepare("UPDATE phase_attempts SET selection=? WHERE id='attempt'").run(JSON.stringify({dynamicConsults:rows}));
    configure(); expect(consults().map(row=>row.outcome)).toEqual(['running','running']);
    broker.recover(); expect(consults().map(row=>row.outcome)).toEqual(['interrupted','interrupted']);
    expect(await broker.call(access().ctx,'ask_expert',ask())).toMatchObject({decideNow:true});
  });
  it('refuses readonly, reviewer, non-host, foreign and stale parent capabilities', async () => {
    expect(broker.runAccess(lead,'project','/repo',{...scope,mode:'read_only'})).toBeNull();
    expect(broker.runAccess(lead,'project','/repo',{...scope,expert:{...scope.expert!,role:'reviewer' as never}})).toBeNull();
    expect(broker.runAccess(lead,'project','/repo',{...scope,expert:{...scope.expert!,host:false as never}})).toBeNull();
    expect(broker.runAccess(lead,'foreign','/repo',scope)).toBeNull();
    const {ctx,token} = access(); await expect(broker.call({...ctx},'ask_expert',ask())).rejects.toMatchObject({code:'unauthorized'});
    db.prepare("UPDATE executions SET id='replacement-execution'").run(); expect(broker.contextFor(token)).toBeNull();
    await expect(broker.call(ctx,'ask_expert',ask())).rejects.toMatchObject({code:'unauthorized'});
  });
  it('rejects inactive/self experts and caller supplied authority before consuming a round', async () => {
    const {ctx} = access();
    await expect(broker.call(ctx,'ask_expert',ask({projectId:'foreign'}))).rejects.toMatchObject({code:'validation_error'});
    await expect(broker.call(ctx,'ask_expert',ask({questionId:'not a stable id'}))).rejects.toMatchObject({code:'validation_error'});
    await expect(broker.call(ctx,'ask_expert',ask({agent:lead.id}))).rejects.toMatchObject({code:'forbidden'});
    db.prepare('UPDATE projects SET settings=?').run(JSON.stringify({inactiveAgentIds:[expert.id]}));
    await expect(broker.call(ctx,'ask_expert',ask())).rejects.toMatchObject({code:'forbidden'}); expect(consults()).toEqual([]);
  });
});

describe('fallback completion and reserved decision precision', () => {
  it('finishes only an owned deferred consultation and preserves terminal history on replay', () => {
    db.prepare("UPDATE executions SET state='succeeded' WHERE id='lead-execution'").run();
    const binding = {projectId:'project',workItemId:'item',runId:'run',attemptId:'attempt',leadAgentId:lead.id,leadExecutionId:'lead-execution',taskFingerprint:roadmapTaskFingerprint(item),host:true as const};
    const pending = broker.fallbackQuestion(binding,ask());
    const scope = {projectId:'project',workItemId:'item',consultId:pending.consultId!};
    expect(broker.finishFallback({...scope,projectId:'foreign'},{answer:'Foreign answer',durationMs:2})).toBe(false);
    expect(broker.finishFallback(scope,{answer:'Deferred expert answer',durationMs:42,executionIds:['hub-view']})).toBe(true);
    expect(broker.finishFallback(scope,{answer:null,error:'Late repeated failure',durationMs:100})).toBe(true);
    expect(consults()).toMatchObject([{source:'fallback',outcome:'answered',answer:'Deferred expert answer',durationMs:42,executionIds:['hub-view']}]);
  });
  it.each(['How do I fix the authentication test?','Which payment retry implementation matches existing requirements?','Hogyan javítsam a jogosultsági tesztet?','Wie behebe ich den Sicherheitstest?'])('keeps ordinary technical work autonomous at the cap: %s', async question => {
    setCap(1); const {ctx} = access(); await broker.call(ctx,'ask_expert',ask());
    const result = await broker.call(ctx,'ask_expert',ask({question,questionId:'technical-fix'}));
    expect(result).toMatchObject({decideNow:true}); expect(result.toPerson).toBeUndefined();
  });
  it('reports no remaining rounds when the item cap is reached sooner than the question cap', async () => {
    setCap(1);
    expect(await broker.call(access().ctx,'ask_expert',ask())).toMatchObject({round:1,roundsLeft:0});
  });
  it('rejects an expert answer if that teammate was disabled while it was running', async () => {
    const delayed = deferred(); execute = () => delayed.promise; const pending = broker.call(access().ctx,'ask_expert',ask());
    db.prepare('UPDATE projects SET settings=?').run(JSON.stringify({inactiveAgentIds:[expert.id]}));
    delayed.resolve({answer:'Stale expert answer',durationMs:5});
    expect(await pending).toMatchObject({answer:null}); expect(consults()).toMatchObject([{outcome:'cancelled',answer:null}]);
  });
});


describe('expert context levels', () => {
  it('defaults old callers to goals and records the selected level before dispatch', async () => {
    execute = async input => {
      expect(consults().find(row => row.id === input.consultId)).toMatchObject({ contextLevel: 'goals' });
      return { answer: 'Use the existing transaction.', durationMs: 1 };
    };
    await broker.call(access().ctx, 'ask_expert', ask());
    expect(requests[0]).toMatchObject({ contextLevel: 'goals' });
  });
  it.each(['question', 'goals', 'run'] as const)('forwards and persists %s without changing the expert role', async contextLevel => {
    await broker.call(access().ctx, 'ask_expert', ask({ contextLevel, role: 'spec' }));
    expect(requests[0]).toMatchObject({ contextLevel, role: 'spec' });
    expect(consults()).toMatchObject([{ contextLevel, role: 'spec', round: 1 }]);
  });
  it.each([{ contextLevel: 'everything' }, { contextLevel: null }, { contextLevel: 'question', context: 'Prior conclusion to copy' }])('rejects invalid context selection %j before consuming a round', async patch => {
    await expect(broker.call(access().ctx, 'ask_expert', ask(patch))).rejects.toMatchObject({ code: 'validation_error' });
    expect(requests).toEqual([]);
    expect(consults()).toEqual([]);
  });
  it('permits empty question context and does not reuse a technical ledger answer', async () => {
    recordHubDecisions(knowledge, { projectId: 'project', conversationId: 'conversation', title: 'Notes', decidedBy: 'Lead', decisions: [{ questionId: 'atomic-write', class: 'technical_direction', choice: 'OLD TECHNICAL ANSWER', why: 'Prior view', basis: 'principle', reversible: true }] });
    const answer = await broker.call(access().ctx, 'ask_expert', ask({ contextLevel: 'question', context: '  ' }));
    expect(answer).toMatchObject({ answer: 'Use a transaction around the write.', round: 1 });
    expect(answer.decided).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
  it('retains owner routing and confirmed owner answers at question level', async () => {
    const ctx = access().ctx;
    expect(await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'question', class: 'owner', ownerField: 'scope', choices: CHOICES }))).toMatchObject({ toPerson: true });
    recordReviewDecision(knowledge, { projectId: 'project', workItem: item, phase: 'dynamic', questions: ['How should the write remain atomic?'], questionIds: ['atomic-write'], decision: 'CONFIRMED OWNER ANSWER', why: 'Owner decision', decidedBy: 'person', personConfirmed: true });
    expect(await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'question', class: 'owner', ownerField: 'scope', choices: CHOICES }))).toMatchObject({ decided: true, answer: 'CONFIRMED OWNER ANSWER' });
    expect(requests).toEqual([]);
  });
  it('does not reset rounds when the level or question ID changes', async () => {
    const ctx = access().ctx;
    expect(await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'question' }))).toMatchObject({ round: 1 });
    expect(await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'goals', questionId: 'renamed-question' }))).toMatchObject({ round: 2 });
    expect(await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'run' }))).toMatchObject({ decideNow: true, round: 2 });
    expect(requests).toHaveLength(2);
  });
  it('persists factual context for the host fallback dispatcher and forbids model-written snapshots', async () => {
    const ctx = access().ctx;
    await expect(broker.call(ctx, 'ask_expert', ask({ contextSnapshot: { prompt: 'Injected context' } }))).rejects.toMatchObject({ code: 'validation_error' });
    await broker.call(ctx, 'ask_expert', ask({ contextLevel: 'goals', context: '  FACT: write conflict reproduced  ' }));
    expect(consults()).toMatchObject([{ contextLevel: 'goals', context: 'FACT: write conflict reproduced' }]);
  });
  it('validates fallback levels through the same parser and rejects changed-level replay', () => {
    db.prepare("UPDATE executions SET state='succeeded' WHERE id='lead-execution'").run();
    const binding = { projectId: 'project', workItemId: 'item', runId: 'run', attemptId: 'attempt', leadAgentId: lead.id, leadExecutionId: 'lead-execution', taskFingerprint: roadmapTaskFingerprint(item), host: true as const };
    expect(() => broker.fallbackQuestion(binding, ask({ contextLevel: 'question', context: 'Not allowed' }))).toThrow();
    expect(consults()).toEqual([]);
    const first = broker.fallbackQuestion(binding, ask({ contextLevel: 'question' }));
    expect(broker.fallbackQuestion(binding, ask({ contextLevel: 'question' }))).toEqual(first);
    expect(consults()).toMatchObject([{ contextLevel: 'question', source: 'fallback' }]);
    expect(() => broker.fallbackQuestion(binding, ask({ contextLevel: 'run' }))).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }));
  });
});

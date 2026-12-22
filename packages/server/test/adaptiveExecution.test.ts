import { newLeadBudget, reserveLeadExecution, taskBudget } from '../src/projectLeadResources.ts';
import { randomUUID } from 'node:crypto';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { leadAllocationFingerprint } from '../src/modelSelection.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { runProcess } from '@orqestria/providers';
import { TryoutService } from '../src/tryout.ts';

const runtimes: Runtime[] = [];
afterEach(async () => { for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); } vi.restoreAllMocks(); vi.unstubAllEnvs(); });
// Preserve fixture databases and worktrees: cleanup requires explicit human approval.
const script: ScriptFn = (req) => {
  if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', findings: [] }) };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'result.txt'), `${req.phase}\n`);
  return { answer: 'Completed the requested work.' };
};
async function setup(fn: ScriptFn = script, settings: Record<string, unknown> = {}) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: fn });
  const providers = new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: async (...args) => ({ ...await fakeListModels!(...args), source: 'live' as const }) });
  const rt = makeRuntime(dir, {}, { backend, providers });
  runtimes.push(rt);
  await providers.get();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings }, 'test');
  const agent = rt.agents.create({ name: 'Orion', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', modelSelection: 'auto' } as never, 'test');
  const reviewer = rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-sol' }, 'test');
  const workflow = (steps: StepSettings[]) => {
    const current = rt.workflows.get('small');
    rt.workflows.save('small', { ...current, steps }, current.version, 'test');
  };
  const work = async (title: string, options: { models?: Record<string, { provider: 'claude-code'; model: string; effort: null }> } = {}) => {
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, runPolicy: options }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: agent.id, reviewerAgentIds: [reviewer.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    return rt.orchestrator.latestRun(item.id)!;
  };
  return { rt, dir, backend, project, agent, workflow, work };
}

describe('adaptive models in the existing execution paths', () => {
  it('starts cold after recovery undo across restart and warms only sessions created after that undo', async () => {
    vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ verdict: { kind: 'not_started', reason: 'The report renderer is unavailable.' }, shots: [], url: null, report: 'No report could be rendered.' });
    let sessions = 0;
    const { rt, dir, backend, project, workflow, work } = await setup(async req => ({ ...await script(req),
      ...(req.role === 'lead' && req.mode === 'workspace_write' ? { sessionId: `report-session-${++sessions}`, answer: 'Done.\n```orqestria-screens\n[{"path":"/report","title":"Report"}]\n```' } : {}) }),
    { preview: { enabled: true, command: ['node', 'server.mjs'], paths: ['/report'] } });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'project:overview', docType: 'architecture', title: 'Report requirements', content: 'ORIGINAL_REPORT_REQUIREMENTS must remain in the standalone prompt.', provenance: { source: 'test' }, actor: 'test' });
    const initial = await work('Render the study report');
    expect(initial.blockedDetail).toMatchObject({ code: 'verification_failed' });
    const beforeUndo = backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write');
    // Two automatic repairs precede the terminal hold for the same unavailable prerequisite.
    expect(beforeUndo).toHaveLength(3);
    rt.events.append({ projectId: project.id, type: 'recovery.undone', actor: 'person', payload: { runId: initial.id, workItemId: initial.workItemId } });
    rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); runtimes.splice(runtimes.indexOf(rt), 1);
    const reopened = makeRuntime(dir, {}, { backend }); runtimes.push(reopened);
    reopened.orchestrator.resume(initial.workItemId, 'person', undefined, { recoveryAdvice: 'Repair the original report renderer.', reopenCode: true });
    await reopened.orchestrator.waitForIdle();
    const afterUndo = backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write');
    expect(afterUndo).toHaveLength(6);
    expect(afterUndo[3]!.resumeSessionId).toBeUndefined();
    expect(afterUndo[3]!.prompt).toContain('ORIGINAL_REPORT_REQUIREMENTS');
    expect(afterUndo[4]!.resumeSessionId).toBe('report-session-4');
    expect(afterUndo[5]!.resumeSessionId).toBe('report-session-5');
    reopened.events.append({ projectId: project.id, type: 'recovery.undone', actor: 'person', payload: { runId: 'another-run', workItemId: 'another-item' } });
    reopened.orchestrator.resume(initial.workItemId, 'person', undefined, { recoveryAdvice: 'Verify the original report renderer again.', reopenCode: true });
    await reopened.orchestrator.waitForIdle();
    const later = backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write');
    expect(later).toHaveLength(9);
    expect(later[6]!.resumeSessionId).toBe('report-session-6');
  });
  it('executes and audits phase-specific lead advice while rejecting stale mandate and respecting manual pins', async () => {
    let qualityFailure = false, reviewedFailure = false, reportResolved = true;
    const { rt, backend, project, agent, workflow } = await setup(async req => {
      if (qualityFailure && req.role === 'reviewer' && !reviewedFailure) {
        reviewedFailure = true;
        return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'code', location: 'result.txt:1', evidence: 'The required output value is absent', fix: 'Write the required value' }] }) };
      }
      const result = await script(req);
      return reportResolved && req.role === 'lead' && req.model === 'sonnet' ? { ...result, model: 'claude-sonnet-resolved' } : result;
    });
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const list = await models(provider);
      return provider === 'claude-code' ? { ...list, models: [...list.models, 'future-unseen'], options: [...(list.options ?? []), { id: 'future-unseen', label: 'Fresh observed model', efforts: [], defaultEffort: null }] } : list;
    });
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    workflow([{ type: 'design', reviewerCount: 1 }, { type: 'implementation', reviewerCount: 1 }]);
    const conversationId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(conversationId, project.id, 'Lead allocation', 'test', stamp, stamp);
    const task = rt.chat.tasks.create({ id: randomUUID(), projectId: project.id, conversationId, speakerAgentId: agent.id, originMessageId: null, title: 'Build component', summary: '', consult: [], path: 'board', autonomy: 'autonomous', status: 'running', settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, projectLead: { agentId: agent.id, revision: 1 } } }, 'test');
    const execute = async (revision: number, pinned = false, changed = false, invalid?: { model?: string; effort?: string }) => {
      const created = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Build component', runPolicy: pinned ? { models: { [agent.id]: { provider: 'claude-code', model: 'opus', effort: null } } } : {} }, 'test');
      const item = rt.workItems.update(created.id, { allocation: { mode: 'manual', leadAgentId: agent.id, reviewerAgentIds: [] } }, 'test');
      const choice = (model: string) => ({ provider: 'claude-code', model, effort: null, reason: 'Bounded evidenced phase choice', evidence: ['catalog:claude-code'] });
      const allocation = { decisionId: randomUUID(), taskId: task.id, projectId: project.id, leadAgentId: agent.id, revision, workVersion: item.version, workFingerprint: leadAllocationFingerprint(item, []), phases: { design: choice('sonnet'), implementation: { ...choice('future-unseen'), ...invalid } } };
      rt.db.prepare('UPDATE work_items SET run_policy = ? WHERE id = ?').run(JSON.stringify({ ...item.runPolicy, leadAllocations: { [agent.id]: allocation } }), item.id);
      if (changed) rt.workItems.update(item.id, { description: 'A changed output format' }, 'person');
      rt.chat.tasks.update(task.id, { status: 'running', workItemIds: [item.id] }, 'test');
      await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
      return rt.orchestrator.latestRun(item.id)!;
    };
    const run = await execute(1);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet', 'future-unseen']);
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.modelSelections).toMatchObject({ [agent.id]: { source: 'project_lead', requestedModel: 'sonnet', model: 'claude-sonnet-resolved', leadAllocation: { phase: 'design', revision: 1, actualWorkVersion: expect.any(Number) } } });
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.leadAllocationResults).toMatchObject({ [agent.id]: { dispatched: { model: 'sonnet' }, reportedModel: 'claude-sonnet-resolved' } });
    reportResolved = false;
    backend.calls.splice(0);
    await execute(0);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['opus', 'sonnet']);
    backend.calls.splice(0);
    await execute(1, true);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['opus', 'opus']);
    backend.calls.splice(0);
    await execute(1, false, true);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['opus', 'sonnet']);
    for (const mode of ['manual', null, 'light'] as const) {
      backend.calls.splice(0); rt.agents.update(agent.id, { modelSelection: mode }, 'person');
      await execute(1);
      expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(mode === 'light' ? ['haiku', 'haiku'] : ['opus', 'opus']);
    }
    rt.agents.update(agent.id, { modelSelection: 'auto' }, 'person');
    workflow([{ type: 'implementation', reviewerCount: 1, level: 'strong' }]);
    backend.calls.splice(0); await execute(1);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['opus']);
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    qualityFailure = true; backend.calls.splice(0);
    const fixed = await execute(1);
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['future-unseen', 'opus']);
    expect(rt.orchestrator.attempts(fixed.id).at(-1)?.selection.modelSelections).toMatchObject({ [agent.id]: { source: 'auto', reason: 'verified_failure', escalated: true } });
    expect(rt.orchestrator.attempts(fixed.id).at(-1)?.selection.leadAllocationResults).toMatchObject({ [agent.id]: { outcome: 'verified_quality_escalation', requested: { model: 'future-unseen' }, dispatched: { model: 'opus' } } });
    qualityFailure = false;
    vi.spyOn(rt.engines, 'blockOf').mockImplementation(provider => provider === 'claude-code' ? null : 'check_failed');
    for (const invalid of [{ model: 'not-observed' }, { effort: 'unsupported-effort' }]) {
      backend.calls.splice(0);
      const rejected = await execute(1, false, false, invalid);
      expect(rejected.state).toBe('blocked');
      expect(backend.calls).toHaveLength(0);
      expect(rt.orchestrator.attempts(rejected.id).at(-1)?.selection.leadAllocationResults).toMatchObject({ [agent.id]: { outcome: 'candidate_rejected', dispatched: null, reportedModel: null, failure: 'model_unsupported' } });
    }

  // Multiple real repositories/phases are verified here; this is not a latency contract.
  }, 60_000);

  it.each(['owner','work','membership','item_pin','agent_pin','cancel','budget'] as const)('revalidates queued allocation admission and honest dispatch audit after %s changes', async change=>{
    const {rt,backend,project,agent,workflow}=await setup();
    workflow([{type:'design',reviewerCount:1},{type:'implementation',reviewerCount:1}]);
    rt.projectLead.update(project.id,{agentId:agent.id,autonomy:'autonomous',instructions:'Original mandate',expectedRevision:0},'person');
    const conversationId=randomUUID(),at=new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(conversationId,project.id,'Admission fixture','person',at,at);
    const task=rt.chat.tasks.create({id:randomUUID(),projectId:project.id,conversationId,speakerAgentId:agent.id,originMessageId:null,title:'Design profile',summary:'Design persistent profile',consult:[],path:'board',autonomy:'autonomous',status:'running',settings:{...HUB_TASK_DEFAULTS,mergeAtEnd:false,leadBudget:newLeadBudget(10),projectLead:{agentId:agent.id,revision:1}}},'person');
    const created=rt.workItems.create({projectId:project.id,type:'subtask',title:'Design profile',description:'Design persistent profile',acceptance:['Profile design is documented']},'person');
    const item=rt.workItems.update(created.id,{allocation:{mode:'manual',leadAgentId:agent.id,reviewerAgentIds:[]}},'person');
    const recommendation={provider:'claude-code',model:'sonnet',effort:null,reason:'Bounded design work',evidence:['catalog:claude-code']};
    const allocation={decisionId:randomUUID(),taskId:task.id,projectId:project.id,leadAgentId:agent.id,revision:1,workVersion:item.version,workFingerprint:leadAllocationFingerprint(item,[]),phases:{design:recommendation}};
    rt.db.prepare('UPDATE work_items SET run_policy=? WHERE id=?').run(JSON.stringify({...item.runPolicy,leadAllocations:{[agent.id]:allocation}}),item.id);
    rt.chat.tasks.update(task.id,{workItemIds:[item.id]},'person');
    const release=await rt.monitor.acquire('claude-code',new AbortController().signal);
    const outcome=vi.spyOn(rt.monitor,'recordOutcome'), quota=vi.spyOn(rt.monitor,'recordQuota');
    try {
      const run=await rt.orchestrator.start(item.id,'person');
      await expect.poll(()=>rt.monitor.agentSlots().waiting).toBe(1);
      expect(backend.calls).toHaveLength(0);
      if(change==='owner')rt.projectLead.update(project.id,{agentId:agent.id,autonomy:'autonomous',instructions:'Revised mandate',expectedRevision:1},'person');
      if(change==='work')rt.workItems.update(item.id,{description:'A different accepted output format'},'person');
      if(change==='membership')rt.chat.tasks.update(task.id,{workItemIds:[]},'person');
      if(change==='item_pin')rt.db.prepare('UPDATE work_items SET run_policy=?, version=version+1 WHERE id=?').run(JSON.stringify({...rt.workItems.get(item.id).runPolicy,models:{[agent.id]:{provider:'claude-code',model:'opus',effort:null}}}),item.id);
      if(change==='agent_pin')rt.agents.update(agent.id,{modelSelection:'manual',preferredModel:'opus'},'person');
      if(change==='cancel')rt.orchestrator.pause(item.id,'person');
      if(change==='budget'){for(let i=0;i<10;i++)expect(reserveLeadExecution(rt.db,task.id,'other-admitted-'+i)).toBe('reserved');rt.db.prepare('UPDATE runs SET execution_count=? WHERE id=?').run(run.budget.maxExecutions,run.id);}
      release();await rt.orchestrator.waitForIdle();await rt.chat.idle();
      expect(backend.calls).toHaveLength(0);
      expect(rt.db.prepare('SELECT count(*) AS n FROM executions WHERE run_id=?').get(run.id)).toEqual({n:0});
      expect(outcome).not.toHaveBeenCalled();expect(quota).not.toHaveBeenCalled();
      expect(taskBudget(rt.db,task.id)?.spent).toBe(change==='budget'?10:0);
      const audit=rt.orchestrator.attempts(run.id)[0]!.selection.leadAllocationResults as Record<string,unknown>;
      expect(audit).toMatchObject({[agent.id]:{requested:recommendation,dispatched:null,reportedModel:null,outcome:['owner','work','membership','item_pin','agent_pin'].includes(change)?'stale_mandate_or_work':'candidate_rejected'}});
    } finally { release();rt.orchestrator.stop(); }
  });

  it('uses a different model for the same agent and records a durable decision', async () => {
    const { rt, backend, workflow, work, agent } = await setup();
    workflow([{ type: 'implementation', reviewerCount: 1 }, { type: 'documentation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(run.state, JSON.stringify({ reason: run.blockedReason, detail: run.blockedDetail })).toBe('completed');
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet', 'haiku']);
    expect(rt.orchestrator.attempts(run.id)[0]?.selection.modelSelections).toMatchObject({ [agent.id]: { tier: 'balanced', reason: 'development_task', source: 'auto', model: 'sonnet' } });
  });
  it('keeps manual tier ahead of workflow and an item model ahead of both', async () => {
    const { rt, backend, workflow, work, agent } = await setup();
    rt.agents.update(agent.id, { modelSelection: 'light' } as never, 'test');
    workflow([{ type: 'implementation', reviewerCount: 1, level: 'strong' }]);
    await work('Architecture change');
    await work('Another change', { models: { [agent.id]: { provider: 'claude-code', model: 'claude-sonnet-5-5', effort: null } } });
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['haiku', 'claude-sonnet-5-5']);
  });
  // A chat message has no structure beyond its size: the tier is the neutral one, whatever its words ask.
  it('routes chat by its size, not its words, and exposes the persisted decision', async () => {
    const { rt, backend, project, agent } = await setup();
    const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'Summarize project status' }, 'test');
    await rt.chat.idle();
    expect(backend.calls[0]?.model).toBe('sonnet');
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ modelSelection: { tier: 'balanced', source: 'auto', reason: 'development_task', model: 'sonnet' } });
  });
  it('identifies a saved manual Claude alias as documented support when no live catalog is available', async () => {
    const { rt, backend, project, agent } = await setup();
    rt.agents.update(agent.id, { modelSelection: 'manual', preferredModel: 'opus' }, 'test');
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => ({ ...await models(provider), source: 'fallback' }));
    const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'Summarize project status' }, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]?.model).toBe('opus');
    expect(rt.chat.message(sent.messages[1]!.id).modelSelection).toMatchObject({ source: 'agent', reason: 'manual_model', model: 'opus', catalogSource: 'documented_alias' });
  });
  it('escalates only the existing revision after a concrete blocking review and carries findings', async () => {
    let reviewed = false;
    const { rt, backend, workflow, work } = await setup(req => {
      if (req.role === 'reviewer' && !reviewed) { reviewed = true; return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'code', location: 'result.txt:1', evidence: 'The required output value is absent', fix: 'Write the required value' }] }) }; }
      return script(req);
    });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    const calls = backend.calls.filter(c => c.role === 'lead');
    expect(calls.map(c => c.model)).toEqual(['sonnet', 'opus']);
    expect(calls[1]?.prompt).toContain('The required output value is absent');
    expect(rt.orchestrator.attempts(run.id)[1]?.selection.modelSelections).toMatchObject({ [calls[1]!.agent.id]: { escalated: true, reason: 'verified_failure' } });
  });
  // The second: a real defect whose output reads like a setup problem still counts; the runner's facts decide, not its words.
  it.each(['expected fixed.txt', 'GET /orders/42 returned 404 Not Found: connection refused'])('uses real failed test evidence for a bounded stronger revision in the same worktree (%s)', async (message) => {
    const assertion = `require("assert").ok(require("fs").existsSync("fixed.txt"), ${JSON.stringify(message)})`;
    const { rt, backend, workflow, work } = await setup(req => {
      if (req.role === 'lead' && req.model === 'opus') writeFileSync(join(req.cwd, 'fixed.txt'), 'fixed\n');
      return script(req);
    }, { testCommand: [process.execPath, '-e', assertion] });
    // Explicit fixture runner: production sandboxing is unchanged. The only subprocess is this
    // hardcoded Node assertion in the test worktree; no inherited credentials enter its environment.
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async (...args: Parameters<typeof runProcess>) => {
      expect(args[0]).toBe(process.execPath);
      expect(args[1]).toEqual(['-e', assertion]);
      return runProcess(args[0], args[1], { ...args[2], env: { PATH: process.env.PATH ?? '' } });
    } });
    workflow([{ type: 'implementation', reviewerCount: 1 }, { type: 'testing', tests: { fixAttempts: 2 } }]);
    const run = await work('Add settings component');
    expect(run.state, JSON.stringify({ reason: run.blockedReason, detail: run.blockedDetail })).toBe('completed');
    // The default branch fails the same check, so its repair task opens and starts by itself: only this item's calls count.
    const own = rt.worktrees.forWorkItem(run.workItemId)?.path;
    const calls = backend.calls.filter(c => c.role === 'lead' && c.cwd === own);
    expect(calls.map(c => c.model)).toEqual(['sonnet', 'opus']);
    expect(calls[1]?.prompt).toContain(message);
    const outcomes = rt.events.readAfter({ projectId: run.projectId, limit: 5000 }).filter(event => event.type === 'tests.finished' && event.payload.workItemId === run.workItemId);
    expect(outcomes.map(event => event.payload.result)).toEqual(['failed', 'passed']);
    expect(run.executionCount).toBe(3);
  });
  it('does not escalate for missing tools in reviewer feedback', async () => {
    let reviewed = false;
    const { backend, workflow, work } = await setup(req => {
      if (req.role === 'reviewer' && !reviewed) { reviewed = true; return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'environment', location: 'tests', evidence: 'The test runner is not installed', fix: 'Install tooling' }] }) }; }
      return script(req);
    });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    await work('Add settings component');
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet', 'sonnet']);
  });
  it('returns a verified quality repair to the normal executor when a new environment repair reopens its phase', async () => {
    let reviewed = false;
    vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ verdict: { kind: 'not_started', reason: 'The report renderer is unavailable.' }, shots: [], url: null, report: 'Renderer prerequisite missing.' });
    const { rt, backend, workflow, work } = await setup(async req => {
      if (req.role === 'reviewer' && !reviewed) {
        reviewed = true;
        return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'code', location: 'result.txt:1', evidence: 'The report heading is missing', fix: 'Add the required heading' }] }) };
      }
      const result = await script(req);
      return req.role === 'lead' ? { ...result, answer: 'Report ready.\n```orqestria-screens\n[{"path":"/report","title":"Report"}]\n```' } : result;
    }, { preview: { command: [process.execPath, 'server.mjs'], paths: ['/report'] } });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const initial = await work('Render the research report');
    expect(initial.blockedDetail?.code).toBe('verification_failed');
    // The verified quality repair uses opus; unavailable preview repairs return to sonnet.
    expect(backend.calls.filter(call => call.role === 'lead').map(call => call.model)).toEqual(['sonnet', 'opus', 'sonnet', 'sonnet']);
    rt.orchestrator.resume(initial.workItemId, 'owner', undefined, { recoveryAdvice: 'Repair the local renderer prerequisite, retaining the verified report content.' });
    await rt.orchestrator.waitForIdle();
    const leads = backend.calls.filter(call => call.role === 'lead');
    expect(leads.map(call => call.model)).toEqual(['sonnet', 'opus', 'sonnet', 'sonnet', 'sonnet', 'sonnet', 'sonnet']);
    expect(leads[2]!.cwd).toBe(leads[0]!.cwd);
    expect(rt.orchestrator.latestRun(initial.workItemId)!.state).toBe('blocked');
    expect(rt.workItems.get(initial.workItemId).evidence.filter(evidence => evidence.kind === 'preview')).toEqual([]);
  });
  it('holds an uncertain failed writer without starting a stronger model', async () => {
    const { backend, workflow, work } = await setup(req => req.role === 'lead'
      ? { ok: false, processStarted: true, errorClass: 'permission_denied', answer: 'I am uncertain; use a stronger model' }
      : script(req));
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(run.state).toBe('blocked');
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet']);
  });
  // Coffee run 14: an Antigravity reviewer's stream broke after a complete review it wrote from reading the worktree, and the run was
  // held "may have completed an external operation" though its CLI had named every tool it called, all of them local reads.
  it('lets a read-only run whose CLI proved it only read the machine fail without a reconciliation hold', async () => {
    let failed = false;
    const { rt, workflow, work } = await setup(req => {
      if (req.role === 'reviewer' && !failed) { failed = true; return { ok: false, processStarted: true, errorClass: 'unknown', reachedOutside: false, answer: 'The stream was interrupted.' }; }
      return script(req);
    });
    // Antigravity's native tools (its browser) make every run of it one that could reach outside.
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue({ servers: [], nativeToolsUncertain: true } as never);
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired)).toBe(false);
    expect(run.blockedDetail?.code).not.toBe('recovery_required');
  });
  // hacker-gyakorlat (2026-11-24): a Codex lead exited 1 before its first tool, every answer of the person resumed it
  // on the same engine, and the same "may have completed an external operation" question came back.
  it('moves a writer that failed before any effect on to its next engine instead of holding it for the person', async () => {
    let failed = false;
    const { rt, backend, agent, workflow, work } = await setup(req => {
      if (req.role === 'lead' && !failed) { failed = true; return { ok: false, processStarted: true, errorClass: 'unknown', reachedOutside: false }; }
      return script(req);
    });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired)).toBe(false);
    expect(run.blockedDetail?.code).not.toBe('recovery_required');
    expect(backend.calls.filter(c => c.role === 'lead').length).toBeGreaterThan(1);
  });
  // Thin host step 1 (docs/superpowers/plans/2026-11-27-thin-host.md): 30 days of holds were CLIs that failed by themselves
  // (quota, sign-in, timeout) after shell and edit calls whose results their own session files recorded.
  it.each([
    [false, 'goes on'], [true, 'holds'],
  ] as const)('a failed writer whose session left a tool-server call open: %s → %s', async (serverCallOpen, _outcome) => {
    let failed = false;
    const { rt, backend, workflow, work } = await setup(req => {
      if (req.role === 'lead' && !failed) { failed = true; return { ok: false, processStarted: true, errorClass: 'unknown', sessionId: 'cli-session-1' }; }
      return script(req);
    });
    vi.spyOn(rt.orchestrator as never as { sessionLogOf: () => unknown }, 'sessionLogOf').mockReturnValue({
      text: 'Tool calls: Bash: npm run build; Bash: npm test  [no result recorded: it may have run]', whole: true,
      open: ['Bash: npm test'], serverCallOpen, sessionId: 'cli-session-1' });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    const held = rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired);
    expect(held).toBe(serverCallOpen);
    if (serverCallOpen) { expect(run.blockedDetail?.code).toBe('recovery_required'); return; }
    const leads = backend.calls.filter(c => c.role === 'lead');
    expect(leads.length).toBeGreaterThan(1);
    expect(leads[1]!.prompt).toContain('CONTINUE AFTER AN INTERRUPTION');
    expect(leads[1]!.prompt).toContain('Bash: npm test');
  });
  // Thin host, tool effect declarations: a CLI that stopped inside a call to one of Orqestria's own read tools changed nothing.
  it.each([
    [true, 'goes on'], [false, 'holds'],
  ] as const)('a failed writer whose open call was a read the host declared at dispatch: %s → %s', async (declared, _outcome) => {
    const claudeHome = scratchDir();
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome);
    const read = 'mcp__orqestria-roadmap__read_roadmap';
    let failed = false;
    const { rt, backend, workflow, work } = await setup(req => {
      if (req.role !== 'lead' || failed) return script(req);
      failed = true;
      if (declared) req.onDispatch?.([read]);
      const folder = join(claudeHome, 'projects', req.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(folder, { recursive: true });
      const at = new Date().toISOString();
      writeFileSync(join(folder, 's1.jsonl'), [
        { type: 'queue-operation', operation: 'enqueue', timestamp: at, content: 'go' },
        { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'a', name: read, input: { part: 1 } }] } },
      ].map((line) => JSON.stringify(line)).join('\n'));
      return { ok: false, processStarted: true, errorClass: 'unknown' };
    });
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired)).toBe(!declared);
    if (!declared) { expect(run.blockedDetail?.code).toBe('recovery_required'); return; }
    expect(backend.calls.filter(c => c.role === 'lead')[1]!.prompt).toContain('CONTINUE AFTER AN INTERRUPTION');
  });
  it.each([true, undefined])('still holds a failed read-only run that reached outside or did not say (%s)', async (reachedOutside) => {
    const { rt, workflow, work } = await setup(req => req.role === 'reviewer'
      ? { ok: false, processStarted: true, errorClass: 'unknown', ...(reachedOutside === undefined ? {} : { reachedOutside }), answer: 'The stream was interrupted.' }
      : script(req));
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue({ servers: [], nativeToolsUncertain: true } as never);
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail?.code).toBe('recovery_required');
    expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.selection.recoveryRequired)).toBe(true);
  });
  it('reports an unavailable exact choice without silently selecting another model', async () => {
    const { rt, backend, agent, workflow, work } = await setup();
    rt.agents.update(agent.id, { modelSelection: 'manual', preferredModel: 'unavailable-model-999' }, 'test');
    workflow([{ type: 'implementation', reviewerCount: 1 }]);
    const run = await work('Add settings component');
    expect(run.state).toBe('blocked');
    expect(backend.calls).toHaveLength(0);
    expect(rt.agents.get(agent.id).preferredModel).toBe('unavailable-model-999');
  });
  it('keeps setup refusals out of model escalation even when the runner returns exit 1', async () => {
    const { rt, backend, workflow, work } = await setup(script, { testCommand: [process.execPath, '-e', 'process.exit(1)'] });
    Object.defineProperty(rt.orchestrator, 'runProgram', { value: async () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'Secure agent isolation unavailable', timedOut: false, cancelled: false, durationMs: 0, truncated: false }) });
    workflow([{ type: 'implementation', reviewerCount: 1 }, { type: 'testing', tests: { fixAttempts: 1 } }]);
    const run = await work('Add settings component');
    expect(run.state).toBe('blocked');
    expect(backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet', 'sonnet']);
  });
  it('compares legacy strongest and automatic dispatch with the same output and approval gates', async () => {
    const automatic = await setup();
    automatic.workflow([{ type: 'implementation', reviewerCount: 1 }, { type: 'documentation', reviewerCount: 1 }]);
    const automaticRun = await automatic.work('Add settings component');
    const legacy = await setup();
    legacy.rt.agents.update(legacy.agent.id, { modelSelection: null }, 'test');
    legacy.workflow([{ type: 'implementation', reviewerCount: 1 }, { type: 'documentation', reviewerCount: 1 }]);
    const legacyRun = await legacy.work('Add settings component');
    expect([automaticRun.state, legacyRun.state]).toEqual(['completed', 'completed']);
    expect([automaticRun.executionCount, legacyRun.executionCount]).toEqual([4, 4]);
    expect(automatic.backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['sonnet', 'haiku']);
    expect(legacy.backend.calls.filter(c => c.role === 'lead').map(c => c.model)).toEqual(['opus', 'opus']);
    const results = (fixture: typeof legacy, runId: string) => fixture.rt.orchestrator.attempts(runId).map(attempt => attempt.outcome);
    expect(results(automatic, automaticRun.id)).toEqual(results(legacy, legacyRun.id));
  });
  it('checks actual image input support and never overrides an incapable manual model', async () => {
    const { rt, backend, project, agent } = await setup();
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const list = await models(provider);
      return { ...list, options: list.options?.map(option => ({ ...option, inputModalities: provider === 'codex' ? ['text', 'image'] : ['text'] })) };
    });
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/F9sAAAAASUVORK5CYII=', 'base64');
    const picture = await rt.attachments.upload(project.id, { name: 'fixture.png', mime: 'image/png', bytes }, 'test');
    const auto = await rt.chat.send(project.id, { agentId: agent.id, message: 'Summarize this image', attachmentIds: [picture.id] }, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]).toMatchObject({ agent: { provider: 'codex' }, model: 'gpt-6-sol' });
    expect(rt.chat.message(auto.messages[1]!.id).modelSelection).toMatchObject({ tier: 'balanced', catalogSource: 'live', provider: 'codex' });
    rt.agents.update(agent.id, { modelSelection: 'manual', preferredModel: 'claude-haiku-4-5' }, 'test');
    await rt.chat.send(project.id, { agentId: agent.id, conversationId: auto.conversation.id, message: 'Summarize project status' }, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(2);
    expect(backend.calls[1]).toMatchObject({ model: 'claude-haiku-4-5', attachments: [{ kind: 'image', withPrompt: false }] });
    const newPicture = await rt.attachments.upload(project.id, { name: 'new-fixture.png', mime: 'image/png', bytes }, 'test');
    const manual = await rt.chat.send(project.id, { agentId: agent.id, conversationId: auto.conversation.id, message: 'Summarize this image', attachmentIds: [newPicture.id] }, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(2);
    expect(rt.chat.message(manual.messages[1]!.id).failure?.kind).toBe('model_unsupported');
  });
  it('excludes a known insufficient context window without claiming unknown windows verified', async () => {
    const { rt, backend, project, agent } = await setup();
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const list = await models(provider);
      return { ...list, options: list.options?.map(option => ({ ...option, ...(provider === 'claude-code' ? { contextWindow: 10 } : {}) })) };
    });
    await rt.chat.send(project.id, { agentId: agent.id, message: 'Summarize project status' }, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]).toMatchObject({ agent: { provider: 'codex' }, model: 'gpt-6-sol' });
  });
});

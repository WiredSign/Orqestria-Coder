import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { adapters, parseJsonLines } from '@orqestria/providers';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { GOALS_KEY } from '../src/knowledge.ts';
import { runRecord } from '../src/learning/runRecord.ts';
import type { Runtime } from '../src/runtime.ts';
import { EXPERT_MCP_NAME, EXPERT_MCP_PATH, type ExpertConsultationResult, type ExpertConsultRecord } from '../src/workflow/expertMcp.ts';
import { recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const OWNER_TOKEN = 'synthetic-owner-token';
const QUESTION = 'Which existing write pattern should preserve this private fixture note?';
const ANSWER = 'Write the file atomically, then read it back to verify durable data.';
const resources: Array<{ rt: Runtime; server: Server }> = [];
afterEach(async () => {
  for (const { rt, server } of resources.splice(0)) {
    rt.orchestrator.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    rt.close();
  }
  vi.restoreAllMocks();
  // Retain every fixture database and repository; no cleanup or deletion is authorized here.
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, milliseconds = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic integration did not settle within its test bound')), milliseconds);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function access(request: ExecutionRequest): { url: string; headers: Record<string, string> } {
  const definition = request.mcp?.claude?.definitions[EXPERT_MCP_NAME] as { type: string; url: string; headers: Record<string, string> } | undefined;
  if (!definition || definition.type !== 'http') throw new Error('Dynamic writing lead did not receive its scoped expert server');
  return { url: definition.url, headers: { ...definition.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } };
}
const toolCall = (question = QUESTION) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask_expert', arguments: { agent: 'Consultant', role: 'opinion', class: 'technical', question, questionId: 'durable-file-write', context: 'Check the existing file output without changing scope.' } } });
async function ask(request: ExecutionRequest, options: { contextLevel?: 'question' | 'goals' | 'run'; context?: string; background?: boolean } = {}, call: { params: { arguments: Record<string, unknown> } } = toolCall()): Promise<ExpertConsultationResult> {
  const { url, headers } = access(request);
  Object.assign(call.params.arguments, options);
  if (options.contextLevel === 'question') delete (call.params.arguments as { context?: string }).context;
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(call), signal: AbortSignal.timeout(5000) });
  const frame = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).at(-1);
  if (!response.ok || !frame) throw new Error(`Expert RPC did not return an SSE message (${response.status})`);
  const message = JSON.parse(frame.slice(6)) as { result?: { structuredContent?: ExpertConsultationResult; isError?: boolean; content?: Array<{ text: string }> } };
  if (!message.result?.structuredContent) throw new Error(message.result?.content?.[0]?.text ?? 'Expert RPC has no structured result');
  return message.result.structuredContent;
}
function saved(request: ExecutionRequest) {
  writeFileSync(join(request.cwd, 'saved.txt'), 'durable data\n');
  return { answer: 'Saved data and verified it.', processStarted: true, usage: { inputTokens: 30, outputTokens: 10, costUsd: 0.02 } };
}
async function setup(script: ScriptFn, weight: 'light' | 'normal' = 'light') {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  const server = createHttpServer(rt, { token: OWNER_TOKEN });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  resources.push({ rt, server });
  rt.settings.update({ 'providers.maxConcurrent': 1 }, 'test');
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: ['node', '-e', "require('node:assert').match(require('node:fs').readFileSync('saved.txt','utf8'),/durable data/)"] } }, 'test');
  const lead = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
  const expert = rt.agents.create({ name: 'Consultant', role: 'Storage specialist', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Save data', description: 'Save durable data in saved.txt', acceptance: ['The saved file contains durable data'], acceptanceChecks: [[{ kind: 'test' }]], preferredLeadAgentId: lead.id, runPolicy: { weight } }, 'test');
  return { rt, backend, project, item, lead, expert, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
function consultations(rt: Runtime, runId: string): ExpertConsultRecord[] {
  return rt.orchestrator.attempts(runId).flatMap(attempt => (attempt.selection.dynamicConsults ?? []) as ExpertConsultRecord[]);
}

describe('Dynamic expert Runtime and MCP HTTP integration', () => {
  it('keeps the lead moving when its optional pinned expert provider is paused', async () => {
    let response: ExpertConsultationResult | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') throw new Error('Paused expert must never dispatch');
      response = await ask(request, { contextLevel: 'run' });
      return saved(request);
    });
    fixture.rt.agents.update(fixture.expert.id, { provider: 'codex', preferredModel: 'gpt-6-astra', modelSelection: 'manual', fallbackEngines: [], fallbackModels: [] }, 'person');
    fixture.rt.monitor.setPaused('codex', true, 'person');
    fixture.rt.monitor.setPaused('antigravity', true, 'person');
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(fixture.backend.calls.filter(request => request.role === 'reviewer')).toHaveLength(0);
    expect(fixture.backend.calls.filter(request => request.role === 'lead').every(request => request.agent.id === fixture.lead.id)).toBe(true);
    expect(response).toMatchObject({ answer: null, error: expect.any(String) });
    expect(fixture.rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(fixture.rt.workItems.get(fixture.item.id).state).toBe('done');
    expect(fixture.rt.monitor.paused('codex')).toBe(true);
  }, 20_000);

  it.each(['permission', 'report_tool'] as const)('returns bounded expert failure evidence to the lead and durable consultation: %s', async kind => {
    const secret = 'ghp_' + 'x'.repeat(40);
    const native = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '',
      denied_actions: [{ action: 'command', display_name: 'Bash', command: `python -c read_history ${secret}`, request_id: 'private-request' }] } });
    const stderr = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.';
    const events = parseJsonLines(native);
    const errorClass = kind === 'permission' ? adapters.antigravity.classifyError(stderr, events, 0) : 'unknown';
    const log = kind === 'permission' ? `${native}\n${stderr}` : `x`.repeat(6000) + `\nxml-report-reader: executable missing; inspect report.xml with the available file reader. ${secret}`;
    if (kind === 'permission') {
      expect(errorClass).toBe('permission_denied');
      expect(adapters.antigravity.parseRun(events, '2026-11-24T00:00:00Z').answer).toBeFalsy();
    }
    let response: ExpertConsultationResult | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { ok: false, processStarted: true, answer: '', exitCode: kind === 'permission' ? 0 : 127, errorClass, log, stderr: kind === 'permission' ? stderr : log };
      response = await ask(request, { contextLevel: 'run' });
      return saved(request);
    });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(response).toMatchObject({ answer: null, error: expect.any(String), failure: {
      errorClass, exitCode: kind === 'permission' ? 0 : 127, cancelled: false, timedOut: false,
      ...(kind === 'permission' ? { deniedCapabilities: [{ action: 'command', displayName: 'Bash' }] } : {}),
    } });
    const failure = (response as ExpertConsultationResult & { failure: { diagnostic: string } }).failure;
    expect(failure.diagnostic.length).toBeLessThanOrEqual(4000);
    expect(failure.diagnostic).toContain(kind === 'permission' ? 'headless mode cannot prompt' : 'xml-report-reader: executable missing');
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(JSON.stringify(failure)).not.toContain('private-request');
    expect(JSON.stringify(failure)).not.toContain('python -c');
    expect(consultations(fixture.rt, run.id)).toMatchObject([{ outcome: 'failed', failure }]);
    expect(fixture.rt.orchestrator.getRun(run.id).state).toBe('completed');
    if (kind === 'permission') expect(fixture.backend.calls.filter(request => request.role === 'reviewer')).toHaveLength(1);
  }, 20_000);

  it('records an owner answer only through the authenticated owner route for a pending owner question',async()=>{
    const fixture=await setup(request=>{
      saved(request);
      return {answer:'```orqestria-decisions\n'+JSON.stringify([{questionId:'paid-storage',class:'direction',basis:'assumed',choice:'Buy a paid storage plan',why:'Capacity',reversible:false}])+'\n```'};
    });
    const run=await fixture.rt.orchestrator.start(fixture.item.id,'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(fixture.rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({code:'lead_question',class:'owner'});
    const path=`${fixture.base}/api/work-items/${fixture.item.id}/resume`;
    const denied=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer unrelated-fixture-token'},body:JSON.stringify({note:'Approved'})});
    expect(denied.status).toBe(401);await denied.text();
    expect(fixture.rt.orchestrator.getRun(run.id).state).toBe('blocked');
    const confirmed=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${OWNER_TOKEN}`},body:JSON.stringify({note:'I approve the requested paid storage plan.'})});
    expect(confirmed.status).toBe(200);await confirmed.text();
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(fixture.rt.workItems.get(fixture.item.id).state).toBe('done');
  },20_000);

  it('takes the other provider slot when a host-bound expert uses a different provider', async () => {
    let expertCalls=0; let wasWaiting=false;
    let releaseOther!:()=>void;
    const fixture=await setup(async request=> {
      if(request.role==='reviewer') { expertCalls++; return {answer:ANSWER,processStarted:true}; }
      const pending=ask(request,{contextLevel:'question'});
      await new Promise(resolve=>setTimeout(resolve,30));
      wasWaiting=expertCalls===0;
      releaseOther();
      const result=await pending;
      expect(result.answer).toBe(ANSWER);
      return saved(request);
    });
    fixture.rt.agents.update(fixture.expert.id,{provider:'codex'},'test');
    releaseOther=await fixture.rt.monitor.acquire('codex',new AbortController().signal);
    await fixture.rt.orchestrator.start(fixture.item.id,'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(wasWaiting).toBe(true);
    expect(expertCalls).toBe(1);
  },20_000);

  it('answers a writing lead within the same single-slot run, isolates the expert and records usage without exposing text in telemetry', async () => {
    let answer: ExpertConsultationResult | undefined;
    let slots: ReturnType<Runtime['monitor']['agentSlots']> | undefined;
    let ownerAtExpert = 0, expertAtOwner = 0;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') {
        slots = fixture.rt.monitor.agentSlots();
        return { answer: ANSWER, processStarted: true, usage: { inputTokens: 40, outputTokens: 20, costUsd: 0.03 } };
      }
      const scoped = access(request);
      const wrongOwner = await fetch(scoped.url, { method: 'POST', headers: { ...scoped.headers, Authorization: `Bearer ${OWNER_TOKEN}` }, body: JSON.stringify(toolCall()) });
      ownerAtExpert = wrongOwner.status; await wrongOwner.text();
      const wrongExpert = await fetch(`${fixture.base}/api/projects`, { headers: scoped.headers });
      expertAtOwner = wrongExpert.status; await wrongExpert.text();
      answer = await ask(request);
      return saved(request);
    });
    fixture.rt.projectKeys.set(fixture.project.id, 'FIXTURE_PROJECT_KEY', 'synthetic-project-secret');
    fixture.rt.dynamicWorkflow.update(fixture.project.id, { expectedRevision: 0, patch: { ownRules: 'Private fixture rule: preserve all existing notes.' }, reason: 'Synthetic test' }, 'test');
    const acquire = vi.spyOn(fixture.rt.monitor, 'acquire');
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test', { maxExecutions: 12 });
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(answer).toMatchObject({ answer: ANSWER, agent: 'Consultant', round: 1, roundsLeft: 0 });
    expect([ownerAtExpert, expertAtOwner]).toEqual([401, 401]);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(slots).toMatchObject({ running: 1, waiting: 0 });
    expect(fixture.backend.calls).toHaveLength(2);
    const [leadCall, expertCall] = fixture.backend.calls;
    expect(leadCall).toMatchObject({ mode: 'workspace_write', agent: { id: fixture.lead.id }, projectKeys: { FIXTURE_PROJECT_KEY: 'synthetic-project-secret' } });
    expect(Number(leadCall?.mcp?.env?.MCP_TOOL_TIMEOUT)).toBeGreaterThan(20 * 60_000);
    expect(expertCall).toMatchObject({ mode: 'read_only', role: 'reviewer', phase: 'dynamic', agent: { id: fixture.expert.id }, mcp: { claude: { definitions: {} }, allow: ['orqestria_catalog/list_available_skills', 'orqestria_catalog/read_catalog_skill'] } });
    expect(expertCall?.cwd).not.toBe(leadCall?.cwd);
    expect(expertCall?.webSearch).toBe(true);
    expect(expertCall?.projectKeys).toBeUndefined();
    expect(JSON.stringify(expertCall?.mcp)).not.toContain(EXPERT_MCP_NAME);
    expect(JSON.stringify(expertCall)).not.toContain('synthetic-project-secret');
    expect(fixture.rt.orchestrator.getRun(run.id)).toMatchObject({ state: 'completed', leadAgentId: fixture.lead.id, executionCount: 2, dynamicContract: { maxExecutions: 12, maxConsults: 1 } });
    expect(fixture.rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'dynamic').every(attempt => attempt.leadAgentId === fixture.lead.id)).toBe(true);
    expect(fixture.rt.workItems.get(fixture.item.id).state).toBe('done');
    const consult = consultations(fixture.rt, run.id)[0]!;
    const executions = fixture.rt.orchestrator.executions(run.id);
    expect(consult).toMatchObject({ outcome: 'answered', source: 'mcp', role: 'opinion', expertAgentId: fixture.expert.id, answer: ANSWER, round: 1 });
    expect(consult.durationMs).toBeGreaterThanOrEqual(0);
    expect(consult.executionIds).toEqual([executions.find(execution => execution.agentId === fixture.expert.id)!.id]);
    const telemetry = runRecord(fixture.rt.db, fixture.project.id);
    expect(telemetry.dynamic).toMatchObject({ runs: 1, consultations: 1, failedConsultations: 0, finalChecks: 0, byRole: { opinion: 1 } });
    expect(telemetry.runs).toMatchObject({ executionsUsed: 2, executionBudget: 12 });
    expect(telemetry.executions.byRole).toMatchObject({ lead: { count: 1, priced: 1, usd: 0.02 }, reviewer: { count: 1, priced: 1, usd: 0.03 } });
    for (const privateText of [QUESTION, ANSWER, 'Consultant', 'Private fixture rule', 'synthetic-project-secret']) expect(JSON.stringify(telemetry)).not.toContain(privateText);
    const expired = await fetch(`${fixture.base}${EXPERT_MCP_PATH}`, { method: 'POST', headers: access(leadCall!).headers, body: JSON.stringify(toolCall()) });
    expect(expired.status).toBe(401); await expired.text();
  }, 20_000);

  it('refuses to dispatch an expert beyond the same run execution allowance', async () => {
    let result: ExpertConsultationResult | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { answer: 'This expert cannot exceed the frozen execution budget.', processStarted: true };
      result = await ask(request);
      return saved(request);
    });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test', { maxExecutions: 1 });
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(fixture.backend.calls).toHaveLength(1);
    expect(result).toMatchObject({ answer: null, round: 1, roundsLeft: 0 });
    expect(result?.error).toBeTruthy();
    expect(fixture.rt.orchestrator.getRun(run.id)).toMatchObject({ executionCount: 1, dynamicContract: { maxExecutions: 1 } });
    expect(consultations(fixture.rt, run.id)).toMatchObject([{ outcome: 'failed', round: 1, executionIds: [] }]);
    expect(runRecord(fixture.rt.db, fixture.project.id).dynamic).toMatchObject({ consultations: 1, failedConsultations: 1 });
  }, 20_000);

  it('lets the lead work while a background consultation runs, and gives the follow-up round the earlier answer', async () => {
    const answers = ['FIRST ROUND ANSWER', 'SECOND ROUND ANSWER'];
    let collected: ExpertConsultationResult | undefined, started: ExpertConsultationResult | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { answer: answers.shift()!, processStarted: true };
      await ask(request, { contextLevel: 'goals' });
      started = await ask(request, { contextLevel: 'goals', background: true });
      collected = await ask(request, {}, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'expert_answer', arguments: { consultId: started.consultId } } } as never);
      return saved(request);
    }, 'normal');
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(started).toMatchObject({ pending: true, round: 2 });
    expect(collected).toMatchObject({ answer: 'SECOND ROUND ANSWER', round: 2 });
    const [first, second] = fixture.backend.calls.filter(request => request.role === 'reviewer');
    expect(first?.prompt).not.toContain('FIRST ROUND ANSWER');
    expect(second?.prompt).toContain('FIRST ROUND ANSWER');
    expect(consultations(fixture.rt, run.id)).toMatchObject([{ outcome: 'answered', round: 1 }, { outcome: 'answered', round: 2 }]);
  }, 20_000);

  it('supplies only project goals and Roadmap to a goals consultation in an isolated directory', async () => {
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { answer: ANSWER };
      await ask(request);
      return saved(request);
    });
    fixture.rt.knowledge.writeRevision({ projectId: fixture.project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: 'Fixture goal: users retain their notes after a restart.', provenance: { source: 'agent_draft' }, actor: 'test' });
    fixture.rt.roadmap.createItem({ projectId: fixture.project.id, parentId: null, title: 'Durable note storage', description: 'Every note survives application restart.' }, 'test');
    recordReviewDecision(fixture.rt.knowledge, { projectId: fixture.project.id, workItem: fixture.item, phase: 'dynamic', questions: ['Which serialization format is agreed?'], questionIds: ['serialization-format'], decision: 'Use the existing UTF-8 text format.', why: 'The existing interface requires it.', decidedBy: 'person' });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    const expert = fixture.backend.calls.find(request => request.role === 'reviewer');
    expect(consultations(fixture.rt, run.id)).toHaveLength(1);
    expect(expert?.prompt).toContain('Fixture goal: users retain their notes after a restart.');
    expect(expert?.prompt).toContain('Durable note storage');
    expect(expert?.prompt).not.toContain('Use the existing UTF-8 text format.');
    expect(expert?.prompt).not.toContain('The saved file contains durable data');
    expect(expert?.cwd).not.toBe(fixture.project.repoPath);
    expect(expert?.mcp?.readDirs ?? []).not.toContain(fixture.project.repoPath);
    const snapshot = consultations(fixture.rt, run.id)[0]!.contextSnapshot;
    expect(snapshot).toMatchObject({ level: 'goals', repository: 'none', prompt: expert?.prompt });
    expect(snapshot?.contentHash).toBe(createHash('sha256').update(expert!.prompt).digest('hex'));
  }, 20_000);

  it('dispatches a fresh question without inherited task, prior decisions, goals, attachments or repository', async () => {
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { answer: ANSWER };
      await ask(request, { contextLevel: 'question' });
      return saved(request);
    });
    await fixture.rt.attachments.upload(fixture.project.id, { name: 'prior-brief.txt', mime: 'text/plain', bytes: Buffer.from('ATTACHMENT_CONTEXT_EXCLUDED'), workItemId: fixture.item.id }, 'test');
    fixture.rt.knowledge.writeRevision({ projectId: fixture.project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Goals', content: 'GOAL_SENTINEL_EXCLUDED', provenance: { source: 'agent_draft' }, actor: 'test' });
    recordReviewDecision(fixture.rt.knowledge, { projectId: fixture.project.id, workItem: fixture.item, phase: 'dynamic', questions: [QUESTION], questionIds: ['durable-file-write'], decision: 'PRIOR_ANSWER_EXCLUDED', why: 'Prior preference', decidedBy: 'person' });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    const expert = fixture.backend.calls.find(request => request.role === 'reviewer');
    expect(expert).toBeDefined();
    expect(expert?.prompt).toContain(QUESTION);
    for (const text of ['GOAL_SENTINEL_EXCLUDED', 'PRIOR_ANSWER_EXCLUDED', 'ATTACHMENT_CONTEXT_EXCLUDED', fixture.item.description, fixture.item.acceptance[0]!]) expect(expert?.prompt).not.toContain(text);
    expect(expert?.cwd).not.toBe(fixture.project.repoPath);
    expect(expert?.cwd).not.toBe(fixture.backend.calls[0]?.cwd);
    expect(expert?.attachments).toEqual([]);
    expect(expert?.mcp?.readDirs ?? []).toEqual([]);
    expect(expert?.webSearch).toBe(true);
    expect(expert?.expertContext).toMatchObject({ repository: 'none', deniedReadDirs: expect.arrayContaining([fixture.project.repoPath, fixture.backend.calls[0]?.cwd]) });
    expect(consultations(fixture.rt, run.id)[0]?.contextSnapshot).toMatchObject({ level: 'question', repository: 'none', prompt: expert?.prompt });
  }, 20_000);

  it('prepares a complete run dossier with read-only repository access and an exact audit snapshot before dispatch', async () => {
    let auditedAtDispatch = false;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') {
        const run = fixture.rt.orchestrator.latestRun(fixture.item.id)!;
        const snapshot = consultations(fixture.rt, run.id)[0]?.contextSnapshot;
        auditedAtDispatch = snapshot?.prompt === request.prompt;
        return { answer: ANSWER };
      }
      await ask(request, { contextLevel: 'run' });
      return saved(request);
    });
    recordReviewDecision(fixture.rt.knowledge, { projectId: fixture.project.id, workItem: fixture.item, phase: 'dynamic', questions: ['Which format?'], questionIds: ['serialization-format'], decision: 'RUN_PRIOR_DECISION', why: 'Existing interface', decidedBy: 'person' });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    const expert = fixture.backend.calls.find(request => request.role === 'reviewer');
    const snapshot = consultations(fixture.rt, run.id)[0]?.contextSnapshot;
    expect(auditedAtDispatch).toBe(true);
    expect(snapshot).toMatchObject({ level: 'run', repository: 'read_only', prompt: expert?.prompt });
    expect(snapshot?.historyPath).toBeTruthy();
    const history = readFileSync(snapshot!.historyPath!, 'utf8');
    expect(history).toContain(fixture.item.description);
    expect(history).toContain('RUN_PRIOR_DECISION');
    expect(snapshot?.historyHash).toBe(createHash('sha256').update(history).digest('hex'));
    expect(expert?.cwd).toBe(fixture.backend.calls[0]?.cwd);
    expect(expert?.mcp?.readDirs).toContain(join(snapshot!.historyPath!, '..'));
    expect(expert?.attachments).toEqual([]);
    expect(expert?.webSearch).toBe(true);
  }, 20_000);

  it('keeps the independent context policy through the Hub fallback and records the exact dispatched prompt', async () => {
    let leads = 0;
    const fixture = await setup(async request => {
      if (request.phase === 'chat') {
        const connection = request.mcp?.claude?.definitions.orqestria_catalog as { url: string; headers: Record<string, string> };
        const response = await fetch(connection.url, { method: 'POST', headers: { ...connection.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_catalog_skill', arguments: { skillId: method.id, contentHash: method.contentHash } } }) });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('FALLBACK_METHOD_SENTINEL');
        return { answer: ANSWER, processStarted: true };
      }
      if (++leads === 1) return { answer: '```orqestria-question\n' + JSON.stringify({ agent: 'Consultant', role: 'opinion', class: 'technical', question: QUESTION, questionId: 'independent-fallback', contextLevel: 'question' }) + '\n```', processStarted: true };
      return saved(request);
    });
    const method = fixture.rt.skills.create({ name: 'Independent method', description: '', body: 'FALLBACK_METHOD_SENTINEL', projectId: fixture.project.id }, 'test');
    fixture.rt.skills.setAgents(method.id, [fixture.expert.id], 'test');
    fixture.rt.skills.assign({ skillId: method.id, agentId: fixture.expert.id, mode: 'mandatory' }, 'test');
    fixture.rt.projectLead.update(fixture.project.id, { agentId: fixture.expert.id, autonomy: 'autonomous', instructions: 'OWNER_CONTEXT_EXCLUDED', expectedRevision: 0 }, 'test');
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    await new Promise<void>(resolve => setImmediate(resolve));
    await bounded(fixture.rt.chat.idle());
    await bounded(fixture.rt.orchestrator.waitForIdle());
    const fallback = fixture.backend.calls.find(request => request.phase === 'chat');
    expect(fallback).toBeDefined();
    expect(fallback?.prompt).toContain(QUESTION);
    expect(fallback?.prompt).toContain('FALLBACK_METHOD_SENTINEL');
    expect(fallback?.mcp?.claude?.definitions).toHaveProperty('orqestria_catalog');
    expect(fallback?.mcp?.allow).toEqual(['orqestria_catalog/list_available_skills', 'orqestria_catalog/read_catalog_skill']);
    for (const text of [fixture.item.title, fixture.item.description, 'OWNER_CONTEXT_EXCLUDED']) expect(fallback?.prompt).not.toContain(text);
    expect(fallback?.attachments).toEqual([]);
    expect(fallback?.cwd).not.toBe(fixture.project.repoPath);
    expect(fallback?.mcp?.readDirs ?? []).toEqual([]);
    expect(fallback?.mcp?.claude?.definitions ?? {}).not.toHaveProperty('orqestria_roadmap');
    expect(fallback?.webSearch).toBe(true);
    expect(fallback?.expertContext).toMatchObject({ repository: 'none', deniedReadDirs: expect.arrayContaining([fixture.project.repoPath, fixture.backend.calls[0]?.cwd]) });
    const consult = consultations(fixture.rt, run.id)[0];
    expect(runRecord(fixture.rt.db,fixture.project.id).harness.byOwner.expert).toMatchObject({pageReads:1,completeVersions:1});
    expect(consult).toMatchObject({ source: 'fallback', contextLevel: 'question', outcome: 'answered', contextSnapshot: { level: 'question', prompt: fallback?.prompt, repository: 'none' } });
  }, 20_000);

  it('revalidates expert eligibility after preparing its isolated MCP context', async () => {
    let result: ExpertConsultationResult | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') return { answer: 'This revoked expert must never execute.', processStarted: true };
      result = await ask(request);
      return saved(request);
    });
    const prepare = fixture.rt.mcp.forDecision.bind(fixture.rt.mcp);
    vi.spyOn(fixture.rt.mcp, 'forDecision').mockImplementation(async (provider, cwd) => {
      const context = await prepare(provider, cwd);
      fixture.rt.agents.deactivateInProject(fixture.project.id, fixture.expert.id, 'person');
      return context;
    });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(fixture.backend.calls.filter(request => request.role === 'reviewer')).toHaveLength(0);
    expect(result).toMatchObject({ answer: null, round: 1, roundsLeft: 0 });
    expect(result?.error).toBeTruthy();
    expect(fixture.rt.orchestrator.getRun(run.id).executionCount).toBe(1);
    expect(consultations(fixture.rt, run.id)[0]?.outcome).not.toBe('answered');
  }, 20_000);

  it('cancels a real HTTP consultation when its caller disconnects and retains consumed execution accounting', async () => {
    const started = deferred<void>(), aborted = deferred<void>();
    let clientSignal: AbortController | undefined;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') {
        request.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
        started.resolve();
        await bounded(aborted.promise);
        return { ok: false, cancelled: true, answer: '', processStarted: true };
      }
      const { url, headers } = access(request);
      clientSignal = new AbortController();
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(toolCall()), signal: clientSignal.signal });
      await bounded(started.promise);
      clientSignal.abort();
      await response.body?.cancel().catch(() => undefined);
      await bounded(aborted.promise);
      return saved(request);
    });
    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle());
    expect(clientSignal?.signal.aborted).toBe(true);
    expect(fixture.backend.calls).toHaveLength(2);
    const expert = fixture.backend.calls.find(request => request.role === 'reviewer')!;
    expect(expert.signal.aborted).toBe(true);
    const consult = consultations(fixture.rt, run.id)[0]!;
    expect(consult).toMatchObject({ outcome: 'cancelled', answer: null, source: 'mcp', round: 1 });
    expect(consult.executionIds).toHaveLength(1);
    expect(fixture.rt.orchestrator.executions(run.id).find(execution => execution.agentId === fixture.expert.id)?.state).toBe('cancelled');
    expect(fixture.rt.orchestrator.getRun(run.id).executionCount).toBe(2);
    expect(runRecord(fixture.rt.db, fixture.project.id).dynamic).toMatchObject({ consultations: 1, failedConsultations: 1 });
  }, 20_000);
});


describe('expert skill delivery across execution paths', () => {
  it.each(['question', 'goals', 'run'] as const)('delivers mandatory source and live self-only skill reads at %s level', async contextLevel => {
    let read = false;
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') {
        expect(request.prompt).toContain('EXPERT_METHOD_SENTINEL');
        const connection = request.mcp?.claude?.definitions.orqestria_catalog as { url: string; headers: Record<string, string> };
        expect(connection).toBeDefined();
        const response = await fetch(connection.url, { method: 'POST', headers: { ...connection.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_catalog_skill', arguments: { skillId: method.id, contentHash: method.contentHash } } }) });
        const text = await response.text();
        expect(response.status).toBe(200);
        expect(text).toContain('EXPERT_METHOD_SENTINEL');
        read = true;
        return { answer: ANSWER };
      }
      expect((await ask(request, { contextLevel })).answer).toBe(ANSWER);
      return saved(request);
    });
    const method = fixture.rt.skills.create({ name: 'Boundary verification', body: 'EXPERT_METHOD_SENTINEL', description: '', projectId: fixture.project.id }, 'test');
    fixture.rt.skills.setAgents(method.id, [fixture.expert.id], 'test');
    fixture.rt.skills.assign({ skillId: method.id, agentId: fixture.expert.id, mode: 'mandatory' }, 'test');
    await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await fixture.rt.orchestrator.waitForIdle();
    expect(read).toBe(true);
    expect(runRecord(fixture.rt.db,fixture.project.id).harness.byOwner.expert).toMatchObject({pageReads:1,completeVersions:1});
  }, 20000);

  it('materializes required knowledge in the worktree, answers MCP handshake notifications with 202, and never invalidates an approved review that read from the worktree', async () => {
    let docId = '';
    let leadTurns = 0;
    let reviewerTurns = 0;
    const fixture = await setup(async request => {
      const worktreeDoc = readFileSync(join(request.cwd, '.orqestria', 'knowledge', `${docId}.md`), 'utf8');
      expect(worktreeDoc).toContain('Mandatory audit verification.');
      if (request.role === 'lead') {
        leadTurns++;
        const { url, headers } = access(request);
        const initRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) });
        expect(initRes.status).toBe(200);
        expect(initRes.headers.get('content-type')).toContain('application/json');
        const notifRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
        expect(notifRes.status).toBe(202);
        return saved(request);
      }
      reviewerTurns++;
      return { answer: JSON.stringify({ verdict: 'approved', summary: 'Checked implementation and omitted security section from worktree file.', details: 'Verified saved.txt, tests, and required specification.', findings: [], verified: [1] }), processStarted: true };
    });
    const doc = fixture.rt.knowledge.createDocument({
      projectId: fixture.project.id,
      workItemId: fixture.item.id,
      docType: 'architecture',
      title: 'Security & Storage Architecture',
      content: `# Storage\n${'Durable write contract.\n'.repeat(300)}\n## Audit Trail\n${'Mandatory audit verification.\n'.repeat(250)}`,
    }, 'person').document;
    docId = doc.id;
    fixture.rt.workItems.update(fixture.item.id, {
      allocation: { mode: 'manual', leadAgentId: fixture.item.preferredLeadAgentId ?? fixture.lead.id, reviewerAgentIds: [fixture.expert.id] },
      acceptanceChecks: [[{ kind: 'test' }, { kind: 'review' }]],
      weight: { weight: 'normal' },
    }, 'test');

    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test', { maxExecutions: 12 });
    await bounded(fixture.rt.orchestrator.waitForIdle(), 10_000);
    expect(leadTurns).toBe(1);
    expect(reviewerTurns).toBe(1);
    expect(fixture.rt.knowledge.missingRequiredReads(fixture.rt.orchestrator.attempts(run.id)[0]!.id, fixture.lead.id, 'lead')).toEqual([]);
    expect(fixture.rt.knowledge.missingRequiredReads(fixture.rt.orchestrator.attempts(run.id)[0]!.id, fixture.expert.id, 'reviewer')).toEqual([]);
    expect(fixture.rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(fixture.rt.workItems.get(fixture.item.id).state).toBe('done');
  }, 20_000);

  it('wires orqestria_expert over HTTP Bearer MCP with turnTimeoutSec for antigravity leads consulting non-design experts', async () => {
    let sawServer = false;
    let consultAnswer = '';
    const fixture = await setup(async request => {
      if (request.role === 'reviewer') {
        return { answer: 'Preserve restrictive 0600 file permissions by creating the temp file via mkstemp before atomic rename.', processStarted: true };
      }
      const agyServer = request.mcp?.antigravity?.servers?.[EXPERT_MCP_NAME]?.definition as { serverUrl?: string; headers?: Record<string, string> } | undefined;
      expect(agyServer?.serverUrl).toBeTruthy();
      expect(agyServer?.headers?.Authorization).toMatch(/^Bearer \S+$/);
      expect(request.mcp?.requireIsolatedHome).toBe(true);
      expect(request.mcp?.turnTimeoutSec).toBeGreaterThanOrEqual(1260);
      sawServer = true;

      const call = {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'ask_expert',
          arguments: {
            agent: 'Consultant',
            role: 'opinion',
            class: 'technical',
            question: 'Does atomic temp-file rename preserve restrictive mode bits?',
            questionId: 'atomic-file-permissions',
            context: 'Check POSIX rename permission semantics before writing.',
          },
        },
      };
      const response = await fetch(agyServer!.serverUrl!, {
        method: 'POST',
        headers: { ...agyServer!.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(call),
        signal: AbortSignal.timeout(5000),
      });
      const frame = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).at(-1);
      expect(response.ok).toBe(true);
      expect(frame).toBeTruthy();
      const message = JSON.parse(frame!.slice(6)) as { result?: { structuredContent?: ExpertConsultationResult } };
      consultAnswer = message.result?.structuredContent?.answer ?? '';
      return saved(request);
    });
    fixture.rt.agents.update(fixture.lead.id, { provider: 'antigravity' }, 'test');
    fixture.rt.agents.update(fixture.expert.id, { role: 'Security specialist', provider: 'codex' }, 'test');
    fixture.rt.settings.update({ 'providers.maxConcurrent': 2 }, 'test');

    const run = await fixture.rt.orchestrator.start(fixture.item.id, 'test');
    await bounded(fixture.rt.orchestrator.waitForIdle(), 10_000);
    expect(sawServer).toBe(true);
    expect(consultAnswer).toContain('0600');
    expect(fixture.rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(fixture.rt.workItems.get(fixture.item.id).state).toBe('done');
  }, 20_000);
});

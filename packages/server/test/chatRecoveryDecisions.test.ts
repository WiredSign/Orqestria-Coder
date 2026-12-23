import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as processHelpers from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubTaskSettings, type ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import type { AgentInput } from '../src/agents.ts';
import { remainingRunVerification } from '../src/projectLeadResources.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { runRecord } from '../src/learning/runRecord.ts';
import { recoveryState } from '../src/runRecovery.ts';
import { ALLOWANCE_IDS, type AllowanceId } from '../src/workflow/allowances.ts';
import { m } from '@orqestria/i18n';
import { latestCodeStep } from '../src/workflow/steps.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';

const active: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir } of active.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
});
const fence = (name: string, body: unknown) => `\n\`\`\`${name}\n${JSON.stringify(body)}\n\`\`\``;
const fix = 'Inspect the checksum migration and skip old rows';
const decision = (label = 'Skip old rows', serious = true, lead?: string) => fence('orqestria-unblock', { choices: [{ label, instruction: fix, ...(lead ? { lead } : {}) }], serious, why: serious ? 'Needs your decision' : '' });
const reject = JSON.stringify({ verdict: 'changes_requested', summary: 'checksum is missing', findings: [{ severity: 'major', location: 'health.ts:1', evidence: 'old rows have no checksum', fix: 'handle old rows' }] });

async function setup(options: { settleTimeoutMs?: number; approveAfterRecovery?: boolean; diagnosisReply?: string; assumed?: boolean; ownerField?: 'live_data' | 'privacy' | 'asked'; askedQuote?: string; consult?: boolean; renamed?: boolean; beforeRecovery?: (rt: Runtime, task: ChatTask) => void; onDiagnosis?: (rt: Runtime, request: ExecutionRequest) => void; onView?: (request: ExecutionRequest) => Partial<ExecutionResult> | undefined; viewAgent?: Partial<AgentInput>; decisions?: Array<Record<string, unknown> | Array<Record<string, unknown>>>; teammates?: Array<{ name: string; role: string }>; autonomy?: 'autonomous' | 'auto' | 'approval'; description?: string; chatAnswerLabel?: string; onLead?: (rt: Runtime, request: ExecutionRequest) => Promise<void>; owner?: boolean; fallback?: boolean; uncertain?: boolean | 'local'; lead?: string; allowances?: AllowanceId[]; serious?: boolean; silent?: number } = {}) {
  const dir = scratchDir();
  let rt: Runtime;
  let diagnoses = 0;
  let prepared = false;
  let decided = 0;
  // The speaker's scripted ways forward, in order; the last one repeats.
  // An entry that is a list is one decision with several ways forward.
  // A scripted way forward cites the run's real latest attempt as `ATTEMPT` in its evidenceRefs.
  let silent = options.silent ?? 0;
  const nextDecision = () => {
    // A reply of the speaker that ends without any decision block, as a CLI that lost its answer.
    if (silent-- > 0) return 'I looked into it and have thoughts, but no block.';
    const entry = options.decisions![Math.min(decided++, options.decisions!.length - 1)]!;
    const attempt = (rt.db.prepare('SELECT id FROM phase_attempts ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as { id: string } | undefined)?.id;
    const cite = (choice: Record<string, unknown>) => Array.isArray(choice.evidenceRefs)
      ? { ...choice, evidenceRefs: (choice.evidenceRefs as string[]).map((ref) => ref.replace('ATTEMPT', attempt ?? 'ATTEMPT')) } : choice;
    // An entry with an outcome is a whole decision block of its own (a wait, for one).
    if (!Array.isArray(entry) && 'outcome' in entry) return fence('orqestria-unblock', { choices: [], serious: false, assumed: false, why: 'A technical point.', ...entry });
    return fence('orqestria-unblock', { choices: (Array.isArray(entry) ? entry : [entry]).map(cite), serious: options.serious ?? false, assumed: options.assumed ?? false, ...(options.ownerField ? { ownerField: options.ownerField } : {}), ...(options.askedQuote ? { askedQuote: options.askedQuote } : {}), why: 'A technical point.' });
  };
  const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => {
    if (req.phase === 'chat') {
      if (req.prompt.includes('Now write the specification')) return { answer: fence('orqestria-task-spec', {
        title: 'Health endpoint', description: options.description ?? 'Serve GET /health', acceptance: ['GET /health returns 200'],
        workflow: 'task', lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '',
      }) };
      if (req.prompt.includes('is deciding how the stuck work item')) return options.onView?.(req) ?? { answer: 'CHECKSUM-EXPERT-EVIDENCE: old rows predate migration.' };
      // The decision step answers as the latest diagnosis did: a refusal sent back to it gets the same way forward again.
      if (req.prompt.includes('Now decide how the stuck work item')) return { answer: options.decisions ? nextDecision() : decision(diagnoses > 1 ? 'Ignore legacy checksum' : 'Skip old rows', !options.renamed, options.lead) };
      if (req.prompt.includes('is stuck:')) {
        diagnoses += 1;
        options.onDiagnosis?.(rt, req);
        if (diagnoses === 1 && options.diagnosisReply) return { answer: options.diagnosisReply };
        if (options.fallback && diagnoses === 1) return { ok: false, errorClass: 'model_unsupported' };
        if (options.decisions) return { answer: nextDecision() };
        return { answer: options.consult ? `CHECKSUM-DIAGNOSIS${fence('orqestria-consult', [{ agent: 'Orion', question: 'Can old rows be skipped?' }])}` : decision(diagnoses > 1 ? 'Ignore legacy checksum' : 'Skip old rows', !options.renamed, options.lead) };
      }
      if (req.prompt.includes('answered the open question')) return { answer: `Understood, going on as you said.${fence('orqestria-unblock', { choices: [{ label: options.chatAnswerLabel ?? 'Ignore legacy checksum', instruction: fix }], serious: false, why: 'the person decided' })}` };
      return { answer: fence('orqestria-task', { title: 'Health endpoint', summary: 'Load balancer needs health evidence', consult: [] }) };
    }
    if (req.role === 'reviewer') {
      if (req.phase === 'implementation') {
        if (options.approveAfterRecovery && diagnoses > 0) return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified after recovery', findings: [] }) };
        if (options.uncertain === 'local') {
          // An interruption of the lead's own, local-only execution: the worktree and the log are its whole effect.
          const leads = (rt.db.prepare("SELECT e.id FROM executions e JOIN phase_attempts a ON a.id = e.attempt_id WHERE a.state = 'reviewing' AND e.role = 'lead'").all() as Array<{ id: string }>).map((e) => e.id);
          rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true'), '$.interruptedExecutionIds', json(?)) WHERE state = 'reviewing'").run(JSON.stringify(leads));
        } else if (options.uncertain) rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true')) WHERE state = 'reviewing'").run();
        if (!prepared) {
          prepared = true;
          const task = rt.db.prepare('SELECT id FROM chat_tasks LIMIT 1').get() as { id: string };
          options.beforeRecovery?.(rt, rt.chat.tasks.get(task.id));
        }
        return { answer: reject };
      }
      return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    }
    if (req.role === 'lead' && options.onLead) await options.onLead(rt, req);
    if (req.signal.aborted) return { ok: false, cancelled: true, exitCode: null, timedOut: false, quota: [], durationMs: 0, log: '' };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), String(backend.calls.length));
    return { answer: 'Work evidence.' };
  } });
  rt = makeRuntime(dir, {}, { backend });
  // Native CLI isolation has separate MCP tests; these fixtures never launch a real CLI.
  vi.spyOn(rt.mcp, 'forDecision').mockImplementation(async (provider) => provider === 'codex' ? { disable: ['unrelated_external'] }
    : provider === 'antigravity' ? { antigravity: { servers: {} }, requireIsolatedHome: true }
    : { claude: { definitions: {}, model: null }, allow: [] });
  active.push({ rt, dir });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Recovery fixture' }, 'test');
  const lead = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', persona: { mustDo: 'OWNER-PERSONA: preserve existing authority' }, ...(options.fallback ? { fallbackEngines: [{ provider: 'codex' as const, model: null, effort: null }] } : {}) }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  const orion = rt.agents.create({ name: 'Orion', role: 'Software architect', provider: 'claude-code' }, 'test');
  if (options.viewAgent) rt.agents.update(orion.id, options.viewAgent, 'test');
  for (const teammate of options.teammates ?? []) rt.agents.create({ ...teammate, provider: 'claude-code' }, 'test');
  if (options.owner) rt.projectLead.initialize(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', ...(options.allowances ? { allowances: options.allowances } : {}) }, 'person');
  rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 1, restarts: 0 }, 'test');
  const sent = await rt.chat.send(project.id, { message: 'Build the health endpoint', autonomy: options.autonomy ?? 'autonomous', ...(options.owner ? { agentId: lead.id } : {}) }, 'test');
  // A deadline, not a count: a held lead's loop does not wait for the orchestrator, so a count runs out on a slow machine.
  for (const deadline = Date.now() + (options.settleTimeoutMs ?? 55_000); Date.now() < deadline;) {
    await rt.chat.idle();
    // A held lead (onLead) never goes idle: the loop then watches the task and the events instead.
    if (!options.onLead) await rt.orchestrator.waitForIdle();
    const task = rt.chat.tasks.list(sent.conversation.id)[0];
    // Auto mode asks before the start: the person says yes, the recovery that follows is what the test watches.
    if (task?.status === 'awaiting_start') { rt.chat.answer(task.id, 'yes', 'test'); continue; }
    if (task?.status === 'awaiting_unblock' || task?.status === 'done' || (options.uncertain === 'local' && task?.unblock.decided.length)) return { rt, backend, project, task };
    // A recovery that waits for another task has settled too: the item goes on by itself when that task is done.
    if (task?.workItemIds[0] && rt.events.matching(project.id, 'recovery.wait_scheduled', 'workItemId', task.workItemIds[0]).length) return { rt, backend, project, task };
    if (task && options.decisions?.some((entry) => ['drop_obligation', 'change_method', 'revise_criterion'].includes(String((entry as Record<string, unknown>).kind))) && rt.events.matching(project.id, 'recovery.checkpoint', 'taskId', task.id).length) return { rt, backend, project, task };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const last = rt.chat.tasks.list(sent.conversation.id)[0];
  // The final sleep can cross the deadline just as recovery settles. Accept the
  // observed terminal fixture state instead of reporting a false timeout.
  if (last?.status === 'awaiting_unblock' || last?.status === 'done') return { rt, backend, project, task: last };
  throw new Error(`Recovery fixture did not settle: ${last?.status} ${last?.question?.kind ?? ''}`);
}

describe('targeted project-owner recovery decisions', () => {
  it('does not post a needs-you notice for catalog staffing immediately retaken by the lead', async () => {
    const { rt, task } = await setup({ autonomy: 'auto', owner: true, approveAfterRecovery: true,
      diagnosisReply: fence('orqestria-catalog-install', { previewId: 'd952c824-59ad-470c-ac19-78a845c59135', reason: 'Obtain verification expertise' }),
      decisions: [{ kind: 'repair_current', label: 'Verify the result', instruction: 'Run the existing checks.', reversible: true, environment: 'local' }],
      beforeRecovery(runtime) {
        vi.spyOn(runtime.catalogAgent, 'availableFor').mockReturnValue(true);
        vi.spyOn(runtime.catalogAgent, 'installForReply').mockResolvedValue({
          receipt: { id: 'receipt', origin: 'verification', version: '1', kind: 'agent', root: 'agent', installedAt: new Date().toISOString() },
          agents: [{ id: 'agent', name: 'Verifier', active: true }],
          skills: [{ id: 'skill', name: 'Optional method', trust: 'untrusted', usable: false, active: true }],
          workflows: [], templateOnly: false, activated: true,
        });
      },
    });
    (rt.chat as unknown as { reconsiderWaiting(task: ChatTask): void }).reconsiderWaiting(rt.chat.tasks.get(task.id));
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    expect(rt.catalogAgent.installForReply).toHaveBeenCalled();
    expect(rt.events.matching(task.projectId, 'project_lead.question_retaken', 'taskId', task.id)).not.toHaveLength(0);
    const notices = rt.events.readAfter({ projectId: task.projectId, limit: 5000 }).filter(e => e.type === 'notice.posted');
    expect(notices.filter(e => (e.payload.notice as { type: string; what?: string }).type === 'needs_you' && (e.payload.notice as {what?:string}).what === 'stuck')).toHaveLength(0);
  }, 30000);
  describe('operation intent clarification', () => {
    const safe = { kind: 'repair_current', label: 'Verify the result', instruction: 'Run the isolated tests with synthetic fixtures.', reversible: true, environment: 'local', constraints: ['preserve_data', 'no_publication', 'preserve_access'] };
    it('brings the default branch into the work copy on the engine\'s side when the chosen way asks for it', async () => {
      // Seen on Orqestria Finance: the lead could not move its own work copy to main, because Git is the runtime's
      // and the sandbox refuses an agent's writes to the shared repository. The engine merges it before the next attempt.
      const { rt, task } = await setup({ approveAfterRecovery: true, autonomy: 'approval', decisions: [{ ...safe, mergeDefaultBranch: true }] });
      expect(task.status).toBe('awaiting_unblock');
      const queued = vi.spyOn(rt.worktrees, 'queueMerge');
      rt.chat.unblock(task.id, 0, 'person');
      await rt.chat.idle(); await rt.orchestrator.waitForIdle();
      const project = rt.projects.get(task.projectId);
      expect(queued).toHaveBeenCalledWith(expect.any(String), project.defaultBranch, expect.any(String));
    }, 30000);

    it('preserves selected constraints when the person chooses a repair', async () => {
      const { rt, task } = await setup({ approveAfterRecovery: true, autonomy: 'approval', decisions: [safe] });
      expect(task.status).toBe('awaiting_unblock');
      const resume = vi.spyOn(rt.orchestrator, 'resume');
      rt.chat.unblock(task.id, 0, 'person');
      await rt.chat.idle(); await rt.orchestrator.waitForIdle();
      expect(resume).toHaveBeenCalled();
      for (const constraint of safe.constraints) expect(resume.mock.calls[0]![3]?.recoveryAdvice).toContain(constraint);
      for (const constraint of safe.constraints) expect(resume.mock.calls[0]![2]).toContain(constraint);
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'taskId', task.id).at(-1)?.payload.constraints).toEqual(safe.constraints);
    }, 30000);

    it.each([
      'Futtasd a szintetikus teszteket, adattörlés nélkül.',
      'Run the synthetic tests. Do not delete the database.',
      'Führe die synthetischen Tests aus, ohne die Datenbank zu löschen.',
      'Check the package. Do not publish to npm.',
    ])('clarifies prohibitions without granting authority: %s', async instruction => {
      const { rt, task, backend } = await setup({ owner: true, approveAfterRecovery: true, decisions: [
        { ...safe, constraints: undefined, instruction }, safe,
      ] });
      expect(rt.events.matching(task.projectId, 'recovery.sent_back', 'taskId', task.id).some(e => e.payload.refusal === 'operation_intent')).toBe(true);
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'taskId', task.id)).not.toHaveLength(0);
      const resumed = backend.calls.find(c => c.role === 'lead' && c.prompt.includes('Run the isolated tests with synthetic fixtures.'));
      expect(resumed?.prompt).toContain('preserve_data');
      expect(resumed?.prompt).toContain('no_publication');
      expect(task.question?.kind === 'unblock' && task.question.hostReason?.kind === 'owner_decision' && task.question.hostReason.reason).not.toBe('live_data');
    }, 30000);

    it.each([
      'Delete all records in the database.',
      'Do not delete the database except reset the database if tests fail.',
      'Run the example command: drop database customer_records.',
    ])('retains the owner gate for destructive or ambiguous operations: %s', async instruction => {
      const { rt, task } = await setup({ owner: true, decisions: [{ ...safe, constraints: undefined, instruction }] });
      expect(task.status).toBe('awaiting_unblock');
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'taskId', task.id)).toHaveLength(0);
    }, 30000);
  });
  it('does not answer another task recovery question when the person explicitly targets a different task', async () => {
    const { rt, backend, project, task } = await setup({ chatAnswerLabel: 'Skip old rows' });
    const other = rt.chat.tasks.create({ id: 'report-task', projectId: project.id, conversationId: task.conversationId,
      speakerAgentId: null, originMessageId: null, title: 'Shipment report', summary: 'Summarize synthetic dispatches',
      consult: [], path: 'board', autonomy: 'approval', status: 'awaiting_start', settings: task.settings }, 'test');
    const question = rt.chat.tasks.get(task.id).question;
    const resumes = rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!).length;
    const sent = await rt.chat.send(project.id, { conversationId: task.conversationId, taskId: other.id, message: 'Keep shipment report examples local.' }, 'test');
    await rt.chat.idle();
    const reply = backend.calls.find(call => call.phase === 'chat' && call.prompt.includes('Keep shipment report examples local.'))!;
    expect(reply.prompt).not.toContain('answered the open question');
    expect(rt.chat.message(sent.messages[0]!.id).taskId).toBe(other.id);
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!).length).toBe(resumes);
    expect(rt.chat.tasks.get(task.id).question).toEqual(question);
  });
  it('records the actual recovery prompt skill ranges under its exact run, attempt and reply', async () => {
    let shortId = '', longId = '', recoveryMessageId = '';
    let diagnosis: ExecutionRequest | undefined;
    let baseline: ReturnType<typeof runRecord>['harness']['initial'];
    const shortBody = 'Verify authorization before changing security policy.';
    const longBody = 'SECURITY_RECOVERY_METHOD ' + 'x'.repeat(17000 - 'SECURITY_RECOVERY_METHOD '.length);
    const { rt, project, task } = await setup({ owner: true,
      beforeRecovery(runtime, current) {
        const lead = runtime.agents.list().find(agent => agent.name === 'Leo')!;
        const short = runtime.skills.create({ name: 'Authorization review', description: '', body: shortBody, projectId: current.projectId }, 'test');
        const long = runtime.skills.create({ name: 'Security recovery evidence', description: '', body: longBody, projectId: current.projectId }, 'test');
        shortId = short.id; longId = long.id;
        for (const skill of [short, long]) runtime.skills.assign({ skillId: skill.id, agentId: lead.id, phase: 'chat', mode: 'mandatory' }, 'test');
        baseline = runRecord(runtime.db, current.projectId).harness.initial;
      },
      onDiagnosis(runtime, request) {
        diagnosis = request;
        recoveryMessageId = (runtime.db.prepare("SELECT id FROM chat_messages WHERE status='running' AND task_id IS NOT NULL ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
      },
    });
    expect(diagnosis?.prompt).toContain(shortBody);
    expect(diagnosis?.prompt).toContain('SECURITY_RECOVERY_METHOD');
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const attempt = rt.db.prepare('SELECT id FROM phase_attempts WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(run.id) as { id: string };
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'harness.receipt');
    const deliveries = events.filter(event => event.payload.action === 'initial' && [shortId, longId].includes((event.payload.source as { skillId?: string })?.skillId ?? ''));
    expect(deliveries).toHaveLength(2);
    const dispatch = events.find(event => event.payload.action === 'dispatch' && (event.payload.owner as { messageId?: string }).messageId === recoveryMessageId)!;
    for (const delivery of deliveries) expect(delivery.payload.owner).toEqual({ kind: 'chat', agentId: diagnosis!.agent.id,
      dispatchId: (dispatch.payload.owner as { dispatchId: string }).dispatchId, messageId: recoveryMessageId, runId: run.id, attemptId: attempt.id });
    expect(dispatch.payload.initialKnown).toBe(true);
    const short = deliveries.find(event => (event.payload.source as {skillId:string}).skillId === shortId)!;
    const long = deliveries.find(event => (event.payload.source as {skillId:string}).skillId === longId)!;
    expect(short.payload).toMatchObject({ offset: 0, end: shortBody.length, total: shortBody.length,
      source: { skillId: shortId, contentHash: rt.skills.get(shortId).contentHash, sourceChars: shortBody.length, deliveredChars: shortBody.length } });
    expect(long.payload).toMatchObject({ offset: 0, total: 17000,
      source: { skillId: longId, contentHash: rt.skills.get(longId).contentHash, sourceChars: 17000 } });
    const selectedLong = rt.skills.select({agentId:diagnosis!.agent.id,phase:'chat',projectId:project.id}).selected.find(skill => skill.skillId === longId)!;
    expect(long.payload.end).toBe(selectedLong.body.length - '\n\n[… truncated]'.length);
    expect(long.payload.end).toBeGreaterThan(0); expect(long.payload.end).toBeLessThan(17000);
    expect(runRecord(rt.db, project.id).harness.initial).toEqual({ ...baseline!, offered: baseline!.offered + 2,
      served: baseline!.served + 2, complete: baseline!.complete + 1, mandatory: baseline!.mandatory + 2 });
  }, 30000);

  it('discards a recovery decision whose project-owner authority was revoked before the result returned', async () => {
    let diagnosis: ExecutionRequest | undefined;
    const { rt, task } = await setup({ renamed: true, beforeRecovery(runtime, current) {
      const owner = runtime.agents.list().find((agent) => agent.name === 'Orion')!;
      runtime.projectLead.update(current.projectId, { agentId: owner.id, autonomy: 'autonomous', instructions: 'RECOVERY MANDATE: preserve the assigned delivery', expectedRevision: 0 }, 'person');
    }, onDiagnosis(runtime, request) {
      diagnosis = request;
      const current = runtime.db.prepare('SELECT project_id FROM chat_tasks LIMIT 1').get() as { project_id: string };
      const policy = runtime.projectLead.get(current.project_id).policy;
      runtime.projectLead.update(current.project_id, { ...policy, agentId: null, expectedRevision: policy.revision }, 'person');
    } });
    expect(diagnosis!.agent.name).toBe('Orion');
    expect(diagnosis!.prompt).toContain('RECOVERY MANDATE: preserve the assigned delivery');
    expect(diagnosis!.signal.aborted).toBe(true);
    expect(task).toMatchObject({ status: 'awaiting_unblock', autonomy: 'approval', question: { choices: [] } });
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.state).toBe('blocked');
    expect(rt.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.recovery_strategy'").get()).toEqual({ n: 0 });
  });

  it('does not resume blocked work beside a surviving recovery decision process', async () => {
    const { rt, task } = await setup();
    const last = rt.db.prepare("SELECT id FROM chat_messages WHERE task_id = ? AND role = 'assistant' AND kind = 'message' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(task.id) as { id: string };
    rt.events.append({ projectId: task.projectId, type: 'chat.task_step_spawned', payload: { taskId: task.id, messageId: last.id, dispatchId: 'old-decision', pgid: 99_999_999, processStartedAt: null }, actor: 'system' });
    vi.spyOn(processHelpers, 'groupAlive').mockImplementation((pgid) => pgid === 99_999_999);
    expect(() => rt.chat.unblock(task.id, 'retry', 'person')).toThrow(/process/);
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.state).toBe('blocked');
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });

  it('uses bounded task evidence without reading the full conversation or board and preserves the owner', async () => {
    let historyReads: ReturnType<typeof vi.spyOn>;
    let boardReads: ReturnType<typeof vi.spyOn>;
    const { rt, backend, task } = await setup({ owner: true, beforeRecovery: (runtime, task) => {
      runtime.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, proposals, created_at) VALUES ('unrelated', ?, 'user', 'person', ?, 'done', '[]', ?)").run(task.conversationId, 'UNRELATED-CONVERSATION-SECRET'.repeat(500), new Date().toISOString());
      historyReads = vi.spyOn(runtime.chat, 'messages');
      boardReads = vi.spyOn(runtime.workItems, 'list');
    } });
    const call = backend.calls.find((c) => c.phase === 'chat' && c.prompt.includes('is stuck:'))!;
    expect(call.agent.name).toBe('Leo');
    expect(call.prompt).toContain('OWNER-PERSONA');
    expect(call.prompt).toContain('GET /health returns 200');
    expect(call.prompt).toContain('old rows have no checksum');
    expect(call.prompt).toContain('Remaining execution budget');
    expect(call.prompt).not.toContain('UNRELATED-CONVERSATION-SECRET');
    expect(call.prompt).not.toContain('BOARD OF THE PROJECT');
    // Current shared recovery guidance produces about 35,534 characters. Keep the
    // envelope below 36,000: adding the unrelated 14,500-character history still
    // fails this bound, alongside the exact no-leak and no-history-read assertions.
    expect(call.prompt).not.toContain('REVIEW CAPABILITY NEEDS');
    expect(call.prompt.length).toBeLessThan(36_000);
    const overview = JSON.parse(call.prompt.split('\n').find(line => line.startsWith('{"schemaVersion":1,"projectId"'))!);
    expect(overview.executions).toMatchObject({ shown: [], readReference: expect.stringContaining('/executions') });
    expect(overview.executions.omitted).toBe(overview.executions.total);
    expect(overview.work.counts).toBeDefined();
    expect(historyReads!.mock.calls).toHaveLength(0);
    expect(boardReads!.mock.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id).speakerAgentId).toBe(call.agent.id);
  });

  it("lets the read-only diagnosis read the stuck task's worktree, and tells it where that is", async () => {
    const { rt, backend, task } = await setup();
    const worktree = rt.worktrees.forWorkItem(task.workItemIds[0]!)!;
    expect(worktree.path).toBeTruthy();
    const call = backend.calls.find((c) => c.phase === 'chat' && c.prompt.includes('is stuck:'))!;
    expect(call.mode).toBe('read_only');
    expect(call.mcp?.readDirs).toContain(worktree.path);
    expect(call.prompt).toContain(worktree.path);
  });

  it('charges diagnosis, specialist consultation and final decision to the same existing run budget', async () => {
    const { rt, backend, task } = await setup({ consult: true });
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const workflowCalls = backend.calls.filter((call) => call.phase !== 'chat').length;
    expect(run.executionCount).toBe(workflowCalls + 3);
    const final = backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('Now decide how the stuck work item'))!;
    expect(final.prompt).toContain('CHECKSUM-EXPERT-EVIDENCE');
    expect(final.prompt).toContain('CHECKSUM-DIAGNOSIS');
  });

  it('runs a teammate\'s view whose CLI died at start, with nothing done, once more on the next engine', async () => {
    const providers: string[] = [];
    const { backend } = await setup({ consult: true, viewAgent: { provider: 'codex', fallbackEngines: [{ provider: 'claude-code', model: null, effort: null }] }, onView: (req) => {
      providers.push(req.agent.provider);
      // As the live runtime recorded Cleo's step on 2026-11-03 18:59: the process started and died in 46 ms while loading its configuration.
      if (req.agent.provider === 'codex') return { ok: false, processStarted: true, errorClass: 'unknown', exitCode: 1, cancelled: false, timedOut: false, quota: [], durationMs: 46, log: 'Operation not permitted (os error 1)' };
      return undefined;
    } });
    expect(providers).toEqual(['codex', 'claude-code']);
    const final = backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('Now decide how the stuck work item'))!;
    expect(final.prompt).toContain('CHECKSUM-EXPERT-EVIDENCE');
  });

  it('allows three distinct approaches on one cause but stops an actual repeated failed strategy', async () => {
    const { rt, task } = await setup({ autonomy: 'auto', decisions: [
      { kind: 'repair_current', label: 'Skip old rows', instruction: fix },
      { kind: 'consult_existing', label: 'Ask Maya', instruction: 'Maya checks the checksum rule', lead: 'Maya' },
      { kind: 'repair_current', label: 'Ignore legacy checksum', instruction: 'Treat rows without a checksum as legacy' },
      { kind: 'repair_current', label: 'Rebuild the checksum', instruction: 'Recompute the checksum of old rows' },
    ] });
    const strategies = rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!);
    expect(strategies.map((event) => event.payload.label)).toEqual(['Skip old rows', 'Ignore legacy checksum', 'Rebuild the checksum']);
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    const ladder = recoveryState(rt.db, run.id).ladder!;
    expect(Object.values(ladder.causes)).toEqual([[expect.objectContaining({ class: 'repair' }), expect.objectContaining({ class: 'teammate' }), expect.objectContaining({ class: 'repair' })]]);
    expect(run.executionCount).toBeLessThanOrEqual(run.budget.maxExecutions);
    expect(task.status).toBe('awaiting_unblock');
    expect(task.question?.kind === 'unblock' ? task.question.choices.map((choice) => choice.label) : []).toEqual(['Rebuild the checksum']);
  });

  // Orqestria Finance (2026-12-13): seven ways forward on one cause, each met by the very same failure, spent the run's
  // 40 executions. Once three of them changed nothing, another attempt inside the task is sent back: the obstacle goes
  // to a task that owns it, and the stuck item waits for that task instead of a person.
  it('sends an obstacle that ways forward did not change to a task that owns it, and waits for it', async () => {
    const owner = { title: 'Repair the shared checksum rule', brief: 'Old rows fail the checksum rule on the default branch; fix the rule there.', done: 'Old rows pass the checksum rule on the default branch' };
    // Each way forward here costs a round with two reviewers: the allowance is room for all of them, so only the rule stops them.
    const { rt, backend, task } = await setup({ settleTimeoutMs: 120_000, beforeRecovery: (runtime) => { runtime.db.prepare("UPDATE runs SET budget = json_set(budget, '$.maxExecutions', 400)").run(); }, decisions: [
      { kind: 'repair_current', label: 'Skip old rows', instruction: fix },
      { kind: 'repair_current', label: 'Ignore legacy checksum', instruction: 'Treat rows without a checksum as legacy' },
      { kind: 'repair_current', label: 'Rebuild the checksum', instruction: 'Recompute the checksum of old rows' },
      { kind: 'repair_current', label: 'Patch the checksum reader', instruction: 'Read old rows with a fallback' },
      { kind: 'repair_current', label: 'Rewrite the checksum module', instruction: 'Replace the checksum module' },
      { outcome: 'wait', wait: { kind: 'dependency', newTask: owner, deadline: new Date(Date.now() + 86_400_000).toISOString() } },
    ] });
    const itemId = task.workItemIds[0]!;
    expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', itemId).map((event) => event.payload.label))
      .toEqual(['Skip old rows', 'Ignore legacy checksum', 'Rebuild the checksum', 'Patch the checksum reader']);
    // The first block differed from the rest (the review went on to its exchange limit), so three unchanged steps came after it.
    const ladder = Object.values(recoveryState(rt.db, rt.orchestrator.latestRun(itemId)!.id).ladder!.causes)[0]!;
    expect(new Set(ladder.slice(1).map((step) => step.outcome)).size).toBe(1);
    expect(backend.calls.some((call) => call.phase === 'chat' && call.prompt.includes('left its outcome exactly as it was'))).toBe(true);
    const repair = rt.workItems.list(task.projectId).find((item) => item.title === owner.title)!;
    expect(repair.acceptance).toEqual([owner.done]);
    expect(rt.workItems.dependencies(itemId).map((item) => item.id)).toEqual([repair.id]);
    const wait = rt.orchestrator.getRun(rt.orchestrator.latestRun(itemId)!.id).recoveryWait!;
    expect(wait.condition).toEqual({ kind: 'dependency', workItemId: repair.id });
    // The owner task is queued to start: agent-opened work left in the Backlog never runs, and the wait would last its deadline.
    expect(rt.workItems.get(repair.id).state).not.toBe('backlog');
    expect(rt.chat.tasks.get(task.id).question).toBeNull();
  }, 150_000);

  it('starts an agent-opened task it waits for that sits in the Backlog, when scheduling the wait and on each check', async () => {
    // As a lead names a task opened earlier for the same obstacle: agent work in the Backlog never starts by itself.
    const wait = { kind: 'dependency', workItemId: '', deadline: new Date(Date.now() + 86_400_000).toISOString() };
    let dependencyId = '';
    const { rt, task } = await setup({ beforeRecovery: (runtime) => {
      const projectId = runtime.projects.list()[0]!.id;
      dependencyId = runtime.workItems.create({ projectId, type: 'task', title: 'Restore the test machine', description: 'Bring the machine back.', acceptance: ['the machine answers'], priority: 'high', source: 'agent' }, 'test').id;
      wait.workItemId = dependencyId;
    }, decisions: [{ outcome: 'wait', wait }] });
    expect(rt.orchestrator.getRun(rt.orchestrator.latestRun(task.workItemIds[0]!)!.id).recoveryWait?.condition).toEqual({ kind: 'dependency', workItemId: dependencyId });
    expect(rt.workItems.get(dependencyId).state).not.toBe('backlog');
    // One put back in the Backlog while the wait runs (as before this rule) is queued again by the next check.
    rt.db.prepare("UPDATE work_items SET state = 'backlog' WHERE id = ?").run(dependencyId);
    rt.orchestrator.reconcileRecoveryWaits();
    expect(rt.workItems.get(dependencyId).state).not.toBe('backlog');
  }, 60_000);

  // Orqestria Finance (2026-12-15): a merge waited on an agent-opened task, whose own recovery opened a task for its
  // obstacle, which stopped too: a chain that could never end, each link spending its own runs.
  it('lets a task opened for an obstacle open no task for an obstacle of its own: the person decides', async () => {
    const owner = { title: 'Hand over the machine registry', brief: 'Give the registry entry of the approved test machine.', done: 'The entry is in the project' };
    let waiting = '';
    const { rt, task } = await setup({ beforeRecovery: (runtime) => {
      const projectId = runtime.projects.list()[0]!.id;
      const stuck = runtime.workItems.list(projectId)[0]!;
      // The stuck item is itself an obstacle task agents opened, and other work waits on it.
      runtime.db.prepare("UPDATE work_items SET source = 'agent' WHERE id = ?").run(stuck.id);
      waiting = runtime.workItems.create({ projectId, type: 'task', title: 'Merge the portfolio', description: 'Merge.', acceptance: ['merged'], priority: 'high', source: 'user' }, 'test').id;
      runtime.workItems.addDependency(waiting, stuck.id);
    }, decisions: [{ outcome: 'wait', wait: { kind: 'dependency', newTask: owner, deadline: new Date(Date.now() + 86_400_000).toISOString() } }] });
    expect(waiting).not.toBe('');
    expect(rt.workItems.list(task.projectId).some((item) => item.title === owner.title)).toBe(false);
    expect(rt.orchestrator.getRun(rt.orchestrator.latestRun(task.workItemIds[0]!)!.id).recoveryWait).toBeFalsy();
    // The refused wait goes to the person: asked, or, in Autonomous mode, kept as an open point of a finished task.
    expect(['awaiting_unblock', 'done']).toContain(rt.chat.tasks.get(task.id).status);
    expect(rt.workItems.list(task.projectId).filter((item) => item.source === 'agent')).toHaveLength(1);
  }, 60_000);

  it('hands a task at its token limit to the person, with no teammate diagnosing it', async () => {
    const { rt, task } = await setup({ beforeRecovery: (runtime, chatTask) => {
      runtime.boardSettings.save(chatTask.projectId, { maxTaskTokensMillions: 1 }, 'test');
      runtime.db.prepare(`UPDATE executions SET usage = '{"inputTokens":1500000,"outputTokens":20000}'`).run();
    }, decisions: [{ outcome: 'wait', wait: { kind: 'capacity', deadline: new Date(Date.now() + 86_400_000).toISOString() } }] });
    await vi.waitFor(() => expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock'));
    const question = rt.chat.tasks.get(task.id).question;
    // The work item's executions were set to 1.52M fresh tokens each: their sum, past the 1M limit, is what the card says.
    const reason = question?.kind === 'unblock' ? question.machineReason : null;
    expect(reason).toMatchObject({ kind: 'token_budget_used', scope: 'task', max: 1 });
    expect(reason?.kind === 'token_budget_used' ? reason.used : 0).toBeGreaterThanOrEqual(1.5);
    expect(rt.events.readAfter({ after: 0, limit: 10000 }).some((event) => event.type === 'recovery.action_requested')).toBe(false);
  }, 60_000);

  it('ends a wait on a task that is stuck itself and waits on another, and asks the person', async () => {
    const wait = { kind: 'dependency', workItemId: '', deadline: new Date(Date.now() + 86_400_000).toISOString() };
    let dependencyId = '';
    const { rt, task } = await setup({ beforeRecovery: (runtime) => {
      const projectId = runtime.projects.list()[0]!.id;
      dependencyId = runtime.workItems.create({ projectId, type: 'task', title: 'Restore the test machine', description: 'Bring the machine back.', acceptance: ['the machine answers'], priority: 'high', source: 'agent' }, 'test').id;
      wait.workItemId = dependencyId;
    }, decisions: [{ outcome: 'wait', wait }] });
    const itemId = task.workItemIds[0]!;
    expect(rt.orchestrator.getRun(rt.orchestrator.latestRun(itemId)!.id).recoveryWait?.condition).toEqual({ kind: 'dependency', workItemId: dependencyId });
    // The awaited task stops and waits for a third one that still moves (Orqestria Finance 2026-12-15: a recovery waited
    // on a merge whose own dependency ran): the wait goes on.
    const third = rt.workItems.create({ projectId: task.projectId, type: 'task', title: 'Hand over the registry', description: 'x', acceptance: ['y'], priority: 'high', source: 'user' }, 'test').id;
    rt.workItems.addDependency(dependencyId, third);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(dependencyId);
    rt.db.prepare("UPDATE work_items SET state = 'running' WHERE id = ?").run(third);
    expect(rt.orchestrator.reconcileRecoveryWaits()).toEqual([]);
    // Once nothing along the chain moves (the third waits in a person's Backlog), the wait cannot end by itself any more.
    rt.db.prepare("UPDATE work_items SET state = 'backlog' WHERE id = ?").run(third);
    const ended = rt.orchestrator.reconcileRecoveryWaits();
    expect(ended.map((event) => event.payload.reason)).toEqual(['dependency_stuck']);
    await vi.waitFor(() => expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock'));
    const question = rt.chat.tasks.get(task.id).question;
    expect(question?.kind === 'unblock' ? question.why : '').toContain('Restore the test machine');
  }, 60_000);

  it('ends a wait on a finished task whose merge stopped and nothing retries, and says so', async () => {
    // Orqestria Finance 2026-12-15: the awaited task was done, but its merge met a checkout with a person's
    // uncommitted changes; the wait would have checked for a day on something only the person can change.
    const wait = { kind: 'dependency', workItemId: '', deadline: new Date(Date.now() + 86_400_000).toISOString() };
    let dependencyId = '';
    const { rt, task } = await setup({ beforeRecovery: (runtime) => {
      const projectId = runtime.projects.list()[0]!.id;
      dependencyId = runtime.workItems.create({ projectId, type: 'task', title: 'Report the missing try-out error', description: 'x', acceptance: ['y'], priority: 'high', source: 'agent' }, 'test').id;
      wait.workItemId = dependencyId;
    }, decisions: [{ outcome: 'wait', wait }] });
    const project = rt.projects.get(task.projectId), now = new Date().toISOString();
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(dependencyId);
    rt.db.prepare("INSERT OR IGNORE INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at) VALUES ('wt-dep', ?, ?, '/tmp/wt-dep', 'cai/dep', ?, 'a', 'active', ?, ?)")
      .run(task.projectId, dependencyId, project.defaultBranch, now, now);
    rt.db.prepare("UPDATE worktrees SET status = 'active' WHERE work_item_id = ?").run(dependencyId);
    rt.db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, created_at) VALUES ('int-dep', ?, ?, 'checkout_dirty', ?, 'a', 'b', ?)")
      .run(task.projectId, dependencyId, project.defaultBranch, now);
    const ended = rt.orchestrator.reconcileRecoveryWaits();
    expect(ended.map((event) => event.payload.reason)).toEqual(['dependency_stuck']);
    await vi.waitFor(() => expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock'));
    const question = rt.chat.tasks.get(task.id).question;
    expect(question?.kind === 'unblock' ? question.why : '').toContain('could not be merged');
  }, 60_000);

  it('leaves a person’s own Backlog task where the person put it, even when a wait names it', async () => {
    const wait = { kind: 'dependency', workItemId: '', deadline: new Date(Date.now() + 86_400_000).toISOString() };
    let dependencyId = '';
    const { rt } = await setup({ beforeRecovery: (runtime) => {
      const projectId = runtime.projects.list()[0]!.id;
      dependencyId = runtime.workItems.create({ projectId, type: 'task', title: 'Decide the pricing', description: 'Later.', acceptance: ['decided'], priority: 'low', source: 'user' }, 'test').id;
      wait.workItemId = dependencyId;
    }, decisions: [{ outcome: 'wait', wait }] });
    rt.orchestrator.reconcileRecoveryWaits();
    expect(rt.workItems.get(dependencyId).state).toBe('backlog');
  }, 60_000);

  it('allows a different concrete repair on the same cause without forced role changes', async () => {
    const { rt, backend, task } = await setup({ decisions: [
      { kind: 'repair_current', label: 'Skip old rows', instruction: fix },
      { kind: 'repair_current', label: 'Ignore legacy checksum', instruction: 'Treat rows without a checksum as legacy' },
    ] });
    expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!).map(event => event.payload.label)).toEqual(['Skip old rows', 'Ignore legacy checksum']);
    expect(task.question?.kind === 'unblock' ? task.question.why : '').not.toContain('change class');
    const decisionPrompt = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:')).at(-1)!.prompt;
    expect(decisionPrompt).not.toContain('Choose a different class now');
    expect(decisionPrompt).toContain('A different concrete repair may use the same class');
  });

  it('asks the lead once to confirm a step that declares no owner effect while its words forbid one, then goes on without the person', async () => {
    // The live case of 2026-12-06: a prohibition in the instruction read as deleting live data.
    const forbids = 'Run the allowed tests only on separate synthetic data. Do not delete the database.';
    const { rt, backend, task } = await setup({ owner: true, decisions: [
      { kind: 'repair_current', label: 'Skip old rows', instruction: `${fix}. ${forbids}`, reversible: true, environment: 'local', ownerEffect: 'none' },
    ] });
    // Once per recovery round: the fixture's reviewer rejects every round, so each new round asks once again.
    const refusals = rt.events.matching(task.projectId, 'recovery.sent_back', 'taskId', task.id).map((event) => event.payload.refusal);
    expect(refusals.length).toBeGreaterThan(0);
    expect(new Set(refusals)).toEqual(new Set(['effect_unconfirmed']));
    const asked = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('The host could not apply your last way forward'));
    expect(asked[0]!.prompt).toContain('"delete the database"');
    expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!).map((event) => event.payload.label)).toContain('Skip old rows');
    expect(task.question?.kind === 'unblock' ? task.question.stopReason : undefined).not.toBe('owner_decision');
  });

  it('keeps a step that names an owner effect, or runs a destructive command, with the person', async () => {
    const named = await setup({ owner: true, decisions: [{ kind: 'repair_current', label: 'Reset the rows', instruction: fix, reversible: true, environment: 'local', ownerEffect: 'live_data' }] });
    expect(named.task.status).toBe('awaiting_unblock');
    expect(named.task.question?.kind === 'unblock' ? named.task.question.stopReason : undefined).toBe('owner_decision');
    const command = await setup({ owner: true, decisions: [{ kind: 'repair_current', label: 'Start clean', instruction: `${fix}, then run DROP TABLE checksums`, reversible: true, environment: 'local', ownerEffect: 'none' }] });
    expect(command.task.status).toBe('awaiting_unblock');
    expect(command.rt.events.matching(command.task.projectId, 'recovery.sent_back', 'taskId', command.task.id)).toHaveLength(0);
  });

  describe('level 2: a way forward that changes how the work is done', () => {
    const SENTENCE = 'A rész végén Orion vezeti a dokumentációs lezárást.';
    const drop = { kind: 'drop_obligation', label: 'Drop the closing sentence', instruction: 'Go on without the separate closing note', obligation: SENTENCE };
    // The sentence is in the description from the start, as planning wrote it today; an edit after the block would be a changed mandate.
    const description = `Serve GET /health. ${SENTENCE}`;

    it('applies a dropped obligation by itself in Autonomous mode, with a checkpoint and an undoable note', async () => {
      const { rt, task } = await setup({ decisions: [drop, { kind: 'repair_current', label: 'Then repair', instruction: fix }], description });
      const item = rt.workItems.get(task.workItemIds[0]!);
      expect(item.description).not.toContain(SENTENCE);
      const checkpoints = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id);
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]!.payload).toMatchObject({ taskId: task.id, description: expect.stringContaining(SENTENCE) });
      const notes = rt.chat.messages(task.conversationId).flatMap((message) => (message.note?.kind === 'recovery_step' ? [message.note] : []));
      expect(notes).toEqual([expect.objectContaining({ level: 2, label: 'Drop the closing sentence', undoable: true, checkpointEventId: checkpoints[0]!.id })]);
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', item.id)[0]!.payload).toMatchObject({ label: 'Drop the closing sentence', decisionOwner: 'cortex' });
    });

    const revise = { kind: 'revise_criterion', label: 'Accept any 2xx health answer', instruction: 'Treat a 204 health answer as healthy', criterion: 0, revisedCriterion: 'GET /health answers with a 2xx status', keepsOutcome: true };

    it('revises a too strict criterion by itself in Autonomous mode, keeping the original in an undoable checkpoint', async () => {
      const lead = held();
      const { rt, task } = await setup({ decisions: [revise, { kind: 'repair_current', label: 'Then repair', instruction: fix }], onLead: lead.onLead });
      const item = rt.workItems.get(task.workItemIds[0]!);
      expect(item.acceptance).toEqual(['GET /health answers with a 2xx status']);
      const checkpoint = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id)[0]!;
      expect(checkpoint.payload).toMatchObject({ acceptance: ['GET /health returns 200'] });
      expect(rt.events.matching(task.projectId, 'work_item.criterion_revised', 'workItemId', item.id)[0]!.payload).toMatchObject({ criterion: 0, from: 'GET /health returns 200', to: 'GET /health answers with a 2xx status' });
      await rt.chat.undoRecoveryStep(task.id, checkpoint.id, 'person');
      lead.release();
      expect(rt.workItems.get(item.id).acceptance).toEqual(['GET /health returns 200']);
    });

    it('carries a revision everywhere the criterion lives and sends the work back to be proven again', async () => {
      const { rt, task } = await setup({ decisions: [revise, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      await rt.orchestrator.waitForIdle();
      const item = rt.workItems.get(task.workItemIds[0]!);
      const after = rt.chat.tasks.get(task.id);
      const spec = after.spec!;
      expect([...spec.acceptance, ...spec.subtasks.flatMap((part) => part.acceptance)]).toContain('GET /health answers with a 2xx status');
      expect([...spec.acceptance, ...spec.subtasks.flatMap((part) => part.acceptance)]).not.toContain('GET /health returns 200');
      // The revised criterion is proven again: the work went back to its code step.
      const run = rt.orchestrator.latestRun(item.id)!;
      expect(rt.events.matching(task.projectId, 'run.resumed', 'workItemId', item.id).length).toBeGreaterThan(0);
      const checkpoint = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id)[0]!;
      const codeStep = latestCodeStep(run.phases, run.phases.length)!;
      expect(rt.orchestrator.attempts(run.id).some((attempt) => attempt.phase === run.phases[codeStep] && attempt.createdAt >= checkpoint.createdAt)).toBe(true);
      // Every attempt of the run froze the revised scope, so completion reads the same task the work now serves.
      const fingerprints = rt.orchestrator.attempts(run.id).map((attempt) => attempt.selection.roadmapTaskFingerprint).filter(Boolean);
      expect(fingerprints.every((value) => value === roadmapTaskFingerprint(rt.workItems.get(item.id)))).toBe(true);
    });

    it('applies a revision the person picks on the card', async () => {
      const auto = await setup({ decisions: [revise], autonomy: 'auto' });
      expect(auto.task.status).toBe('awaiting_unblock');
      auto.rt.chat.unblock(auto.task.id, 0, 'person');
      expect(auto.rt.workItems.get(auto.task.workItemIds[0]!).acceptance).toEqual(['GET /health answers with a 2xx status']);
    });

    it('keeps the person\'s own proof and supersedes run proof of the revised criterion, and the undo brings back both', async () => {
      const lead = held();
      const { rt, task } = await setup({ decisions: [revise, { kind: 'repair_current', label: 'Then repair', instruction: fix }], onLead: lead.onLead });
      const item = rt.workItems.get(task.workItemIds[0]!);
      const checkpoint = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id)[0]!;
      const evidence = rt.workItems.get(item.id).evidence;
      expect(evidence.filter((entry) => entry.criterion === 0 && entry.kind !== 'person').every((entry) => entry.invalidatedByAttempt)).toBe(true);
      await rt.chat.undoRecoveryStep(task.id, checkpoint.id, 'person');
      lead.release();
      expect(rt.workItems.get(item.id).evidence).toEqual((checkpoint.payload as { evidence: unknown }).evidence);
    });

    it('never rewrites a person\'s own check when a criterion is revised', async () => {
      const dir = scratchDir(); const rt = makeRuntime(dir); active.push({ rt, dir });
      const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
      const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Ledger', acceptance: ['Totals match', 'Export lists entries'] }, 't');
      rt.workItems.addEvidence(item.id, [{ kind: 'person', criterion: 0, ref: 'I checked the totals', runId: null, by: 'person' }, { kind: 'test', criterion: 0, ref: 'a1', runId: 'r1', by: 'orchestrator' }], 'person');
      const revised = rt.workItems.reviseAcceptance(item.id, ['Totals match to the cent', 'Export lists entries'], 'runtime');
      expect(revised.evidence.find((entry) => entry.kind === 'person')).not.toHaveProperty('invalidatedByAttempt');
      expect(revised.evidence.find((entry) => entry.kind === 'test')?.invalidatedByAttempt).toBeTruthy();
    });

    it('gives a revision that changes the business result to the person', async () => {
      const { rt, task } = await setup({ decisions: [{ ...revise, keepsOutcome: false }] });
      expect(task.status).toBe('awaiting_unblock');
      expect(rt.workItems.get(task.workItemIds[0]!).acceptance).toEqual(['GET /health returns 200']);
    });

    // A task the engine started (a repair) has no request language: its card is in the language of the page the person
    // last opened, both the engine's own reason and what the lead is told to write.
    it('writes a refused way forward in the person\'s language when the task has none of its own', async () => {
      const { rt, task, backend } = await setup({ decisions: [{ ...revise, keepsOutcome: false }], beforeRecovery: (runtime, held) => {
        runtime.settings.update({ 'notices.locale': 'hu' }, 'system');
        runtime.db.prepare("UPDATE chat_tasks SET settings = json_remove(settings, '$.locale') WHERE id = ?").run(held.id);
      } });
      expect(task.status).toBe('awaiting_unblock');
      expect(task.question?.kind === 'unblock' ? task.question.why : '').toContain('A projektfelelős javasolt útja');
      expect(backend.calls.filter((call) => call.role === 'lead' && call.prompt.includes('orqestria-unblock')).at(-1)?.prompt).toContain('The person reads Hungarian');
    });

    it('asks the person before a level-2 step in Auto mode, and before any step in Approval mode', async () => {
      const auto = await setup({ decisions: [drop], description, autonomy: 'auto' });
      expect(auto.task.status).toBe('awaiting_unblock');
      expect(auto.rt.workItems.get(auto.task.workItemIds[0]!).description).toContain(SENTENCE);
      expect(auto.task.question?.kind === 'unblock' ? auto.task.question.choices.map((choice) => choice.label) : []).toEqual(['Drop the closing sentence']);
      const approval = await setup({ decisions: [{ kind: 'repair_current', label: 'Skip old rows', instruction: fix }], autonomy: 'approval' });
      expect(approval.task.status).toBe('awaiting_unblock');
      expect(approval.rt.events.matching(approval.task.projectId, 'chat.recovery_strategy', 'workItemId', approval.task.workItemIds[0]!)).toHaveLength(0);
    });

    /** The lead continued after the step waits until the test lets it go: the undo window (no artifact yet) stays open. */
    const held = () => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const onLead = async (rt: Runtime, req: ExecutionRequest) => {
        const stepped = (rt.db.prepare("SELECT 1 FROM events WHERE type = 'recovery.checkpoint' LIMIT 1").get() as unknown) !== undefined;
        if (stepped) await Promise.race([gate, new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }))]);
      };
      return { onLead, release: () => release() };
    };

    it('undoes the step while nothing was committed, and refuses once it was undone', async () => {
      const lead = held();
      const { rt, task } = await setup({ decisions: [drop, { kind: 'repair_current', label: 'Then repair', instruction: fix }], description, onLead: lead.onLead });
      const item = rt.workItems.get(task.workItemIds[0]!);
      const checkpoint = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id)[0]!;
      await rt.chat.undoRecoveryStep(task.id, checkpoint.id, 'person');
      lead.release();
      expect(rt.workItems.get(item.id).description).toContain(SENTENCE);
      const undone = rt.chat.tasks.get(task.id);
      expect(undone.status).toBe('awaiting_unblock');
      // The project lead's way forward is the person's to take or leave; taking it continues the paused run.
      expect(undone.question?.kind === 'unblock' ? undone.question.choices.map((choice) => choice.label) : []).toEqual(['Drop the closing sentence']);
      expect(rt.chat.messages(task.conversationId).some((message) => message.note?.kind === 'recovery_undone')).toBe(true);
      await expect(rt.chat.undoRecoveryStep(task.id, checkpoint.id, 'person')).rejects.toMatchObject({ code: 'conflict' });
      const resumedBefore = rt.events.matching(task.projectId, 'run.resumed', 'workItemId', item.id).length;
      rt.chat.unblock(task.id, 0, 'person');
      expect(rt.chat.tasks.get(task.id).status).toBe('running');
      expect(rt.events.matching(task.projectId, 'run.resumed', 'workItemId', item.id).length).toBe(resumedBefore + 1);
    });

    it('keeps the person\'s later edit: the undo is refused with a version conflict', async () => {
      const lead = held();
      const { rt, task } = await setup({ decisions: [drop, { kind: 'repair_current', label: 'Then repair', instruction: fix }], description, onLead: lead.onLead });
      const item = rt.workItems.get(task.workItemIds[0]!);
      const checkpoint = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item.id)[0]!;
      rt.workItems.update(item.id, { title: 'Health endpoint (renamed by the person)' }, 'person');
      await expect(rt.chat.undoRecoveryStep(task.id, checkpoint.id, 'person')).rejects.toMatchObject({ code: 'version_conflict' });
      lead.release();
      expect(rt.workItems.get(item.id).title).toBe('Health endpoint (renamed by the person)');
      expect(rt.workItems.get(item.id).description).not.toContain(SENTENCE);
    });

    // A method change whose basis names this run's attempt plus a reference the host does not know (a commit hash):
    // the unknown one is the speaker's noise, not a changed mandate, and the step goes on by itself.
    const method = { kind: 'change_method', label: 'Probe through a long-lived server', instruction: 'Keep the server running for the whole check and call GET /health against it', criteria: [0, 3],
      changeFromPrevious: 'The server stays up for the whole check instead of a short-lived start', verification: 'GET /health answers 200 while the server keeps running', reversible: true, environment: 'local' };

    it.each(['autonomous', 'auto'] as const)('applies a reversible assumed method only within %s authority', async autonomy => {
      const { rt, task } = await setup({ autonomy, assumed: true, decisions: [{ ...method, evidenceRefs: ['ATTEMPT'] }] });
      const checkpoints = rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', task.workItemIds[0]!);
      expect(checkpoints).toHaveLength(autonomy === 'autonomous' ? 1 : 0);
      if (autonomy === 'auto') expect(task.status).toBe('awaiting_unblock');
      else expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!)[0]!.payload).toMatchObject({ assumed: true });
    });

    it.each(['live_data', 'privacy', 'asked'] as const)('keeps the structured %s owner decision despite neutral assumed-method prose', async ownerField => {
      // asked rests on the person's own words: here the message they wrote to start the task.
      const { rt, task } = await setup({ assumed: true, ownerField, ...(ownerField === 'asked' ? { askedQuote: 'build the  health endpoint' } : {}), decisions: [{ ...method, evidenceRefs: ['ATTEMPT'] }] });
      expect(task.status).toBe('awaiting_unblock');
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', task.workItemIds[0]!)).toHaveLength(0);
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!)).toHaveLength(0);
    });

    // A data-import task, far from the reported case (saving a payout address): the lead claims the person wants to
    // decide, but nothing the person wrote says so. The claim is dropped, and the lead's own reversible way goes on.
    it.each([undefined, 'I want to approve every import myself'])('decides an asked stop itself when the person never said so (quote %s)', async askedQuote => {
      const { rt, task } = await setup({ assumed: true, ownerField: 'asked', ...(askedQuote ? { askedQuote } : {}), decisions: [{ ...method, evidenceRefs: ['ATTEMPT'] }] });
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', task.workItemIds[0]!)).toHaveLength(1);
    });

    it('applies a method change by itself in Autonomous mode although one of its references is unknown', async () => {
      const { rt, task } = await setup({ decisions: [{ ...method, evidenceRefs: ['ATTEMPT', 'f4aab7c'] }, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      const item = task.workItemIds[0]!;
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item)).toHaveLength(1);
      expect(rt.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', item)[0]!.payload).toMatchObject({ label: 'Probe through a long-lived server', decisionOwner: 'cortex' });
    });

    it('reads the attempt id inside a reference the lead annotated, and applies the method change without sending it back', async () => {
      const { rt, task } = await setup({ decisions: [{ ...method, evidenceRefs: ['attempt:ATTEMPT — preview, failed; the final check was blocked', 'tests/run.mjs:40 — installer branch'] }, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      const item = task.workItemIds[0]!;
      expect(rt.events.matching(task.projectId, 'recovery.sent_back', 'taskId', task.id)).toHaveLength(0);
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item)).toHaveLength(1);
    });

    it('asks the person when no reference of a method change is known, and says so instead of a changed mandate', async () => {
      const { task } = await setup({ autonomy: 'auto', decisions: [{ ...method, evidenceRefs: ['f4aab7c', 'artifact:missing'] }] });
      expect(task.status).toBe('awaiting_unblock');
      const why = task.question?.kind === 'unblock' ? task.question.why : '';
      expect(why).toBe(m.srv_chat_recovery_basis_unknown());
      expect(why).not.toBe(m.srv_chat_recovery_changed());
    });

    it('sends an unchecked method change back to the lead once, and applies its corrected one by itself', async () => {
      const { rt, backend, task } = await setup({ decisions: [{ ...method, evidenceRefs: ['f4aab7c'] }, { ...method, evidenceRefs: ['ATTEMPT'] }, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      const item = task.workItemIds[0]!;
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', item)).toHaveLength(1);
      expect(rt.events.matching(task.projectId, 'recovery.sent_back', 'taskId', task.id).map((event) => event.payload.refusal)).toEqual(['basis_unknown']);
      const asked = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('The host could not apply your last way forward'));
      expect(asked).toHaveLength(1);
      expect(asked[0]!.prompt).toContain('none of its evidenceRefs contains an attempt or artifact id of this run');
    });

    it('sends a way forward naming a lead outside the team back to the lead instead of to the person', async () => {
      const { rt, task } = await setup({ decisions: [{ kind: 'reassign_allowed', label: 'Hand it to Nora', instruction: fix, lead: 'Nora' }, { ...method, evidenceRefs: ['ATTEMPT'] }, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      expect(rt.events.matching(task.projectId, 'recovery.sent_back', 'taskId', task.id).map((event) => event.payload.refusal)).toEqual(['lead_unknown']);
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', task.workItemIds[0]!)).toHaveLength(1);
    });

    it('refuses a sentence that is not in the description: the person decides, nothing changes', async () => {
      const { rt, task } = await setup({ autonomy: 'auto', decisions: [{ ...drop, obligation: 'Orion vezeti a lezárást.' }], description });
      expect(task.status).toBe('awaiting_unblock');
      expect(rt.workItems.get(task.workItemIds[0]!).description).toContain(SENTENCE);
      expect(task.question?.kind === 'unblock' ? task.question.why : '').toContain('could not be applied');
      expect(rt.events.matching(task.projectId, 'recovery.checkpoint', 'workItemId', task.workItemIds[0]!)).toHaveLength(0);
    });
  });

  it('lets the project lead rule a circling finding out with a reason, and the review round does not circle on it again', async () => {
    const { rt, backend, task } = await setup({ decisions: [{ kind: 'repair_current', label: 'Leave old rows to the migration step', instruction: 'Go on with the health endpoint; the migration step handles old rows',
      rulings: [{ finding: 'F1', ruling: 'reject', reason: 'Old rows are the migration step\'s, not this endpoint\'s' }] }, { kind: 'repair_current', label: 'Then repair', instruction: fix }] });
    const item = task.workItemIds[0]!;
    expect(rt.events.matching(task.projectId, 'recovery.findings_ruled', 'taskId', task.id).map((event) => event.payload.rulings)).toEqual([[expect.objectContaining({ finding: 'F1', ruling: 'reject' })]]);
    // The reviewer reports "checksum is missing" every round: after the ruling it is a note, so no review block follows.
    const blocks = rt.events.matching(task.projectId, 'run.blocked', 'workItemId', item).map((event) => (event.payload as { detail?: { code?: string } }).detail?.code);
    expect(blocks.filter((code) => ['review_rounds', 'review_repeated', 'review_stagnation', 'exchange_limit'].includes(code ?? ''))).toEqual(['review_rounds']);
    const decided = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'))[0]!.prompt;
    expect(decided).toContain('F1: health.ts:1: old rows have no checksum');
  });

  it('stops before another recovery model call when the existing budget is exhausted', async () => {
    const { rt, backend, task } = await setup({ consult: true, beforeRecovery: (runtime, task) => {
      const run = runtime.orchestrator.latestRun(task.workItemIds[0]!)!;
      // One workflow revision (lead + reviewer) and one more run remain. The steps still ahead need more
      // than that to be checked, so the allowance counts as used up (budgetReason, 106e69dd): the person
      // decides the cost before anyone diagnoses the block.
      runtime.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ ...run.budget, maxExecutions: run.executionCount + 3 }), run.id);
    } });
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    expect(backend.calls.some((call) => call.phase === 'chat' && (call.prompt.includes('is stuck:') || call.prompt.includes('is deciding how the stuck work item')))).toBe(false);
    expect(run.executionCount).toBe(run.budget.maxExecutions - 1);
    expect(run.executionCount + remainingRunVerification(rt.db, run.id, 'lead', true)).toBeGreaterThanOrEqual(run.budget.maxExecutions);
    expect(task.question).toMatchObject({ machineReason: { kind: 'budget_used', max: run.budget.maxExecutions } });
    expect(task.status).toBe('awaiting_unblock');
  });

  it('does not automatically retry the same instruction under a renamed strategy or increase its budget', async () => {
    let originalBudget = 0;
    const { rt, task } = await setup({ renamed: true, beforeRecovery: (runtime, task) => {
      const run = runtime.orchestrator.latestRun(task.workItemIds[0]!)!;
      originalBudget = run.executionCount + 8;
      runtime.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ ...run.budget, maxExecutions: originalBudget }), run.id);
    } });
    expect(task.unblock.decided).toHaveLength(1);
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.budget.maxExecutions).toBe(originalBudget);
  });

  it('charges every actual provider fallback call in a recovery decision', async () => {
    const { rt, backend, task } = await setup({ owner: true, fallback: true });
    const calls = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'));
    expect(calls.map((call) => call.agent.provider)).toEqual(['claude-code', 'codex']);
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.executionCount).toBe(backend.calls.filter((call) => call.phase !== 'chat').length + 2);
  });

  it('requires reconciliation of uncertain external effects even when the owner says the retry is safe', async () => {
    const { rt, backend, task } = await setup({ uncertain: true, renamed: true });
    expect(backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'))!.prompt).toContain('UNKNOWN EXTERNAL OUTCOME');
    expect(task.unblock.decided).toEqual([]);
    expect(rt.orchestrator.latestRun(task.workItemIds[0]!)!.state).toBe('blocked');
  });

  it('applies the owner\'s decision although an interrupted local-only execution is unresolved, and accepts the flag with it', async () => {
    const { rt, backend, task } = await setup({ uncertain: 'local', renamed: true });
    const diagnosis = backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'))!.prompt;
    expect(diagnosis).toContain('INTERRUPTED LOCAL-ONLY EXECUTION');
    expect(diagnosis).toContain('its shell could still have reached out');
    expect(task.unblock.decided).toEqual([task.workItemIds[0]]);
    const run = rt.orchestrator.latestRun(task.workItemIds[0]!)!;
    // The decision resumed the run (the reviewer blocks it again on its next round, as the fixture rejects every time).
    expect(rt.events.matching(task.projectId, 'run.resumed', 'workItemId', task.workItemIds[0]!).length).toBeGreaterThan(0);
    expect(run.blockedDetail?.code).not.toBe('recovery_required');
    expect(rt.orchestrator.attempts(run.id).find((attempt) => attempt.selection.recoveryRequired)!.selection.recoveryAccepted).toMatchObject({ reason: 'local_only' });
  });

  it('lets the owner decide again once the person has resumed past an uncertain attempt', async () => {
    // The flag sits on the current attempt (an earlier attempt's flag is settled by the later reviewed one, recoveryHold.ts).
    let flagged = false;
    const { rt, task } = await setup({ renamed: true, onDiagnosis: (runtime) => {
      if (flagged) return;
      flagged = true;
      runtime.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true')) WHERE id = (SELECT id FROM phase_attempts ORDER BY created_at DESC, rowid DESC LIMIT 1)").run();
    } });
    expect(task.unblock.decided).toEqual([]);
    rt.chat.unblock(task.id, 'retry', 'person');
    for (let i = 0; i < 150 && !rt.chat.tasks.get(task.id).unblock.decided.length; i++) {
      await rt.chat.idle();
      await rt.orchestrator.waitForIdle();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(rt.chat.tasks.get(task.id).unblock.decided).toEqual([task.workItemIds[0]]);
  });

  it('assigns an owner-selected specialist through the existing allocation and run', async () => {
    const { rt, backend, task } = await setup({ renamed: true, lead: 'Orion' });
    expect(rt.agents.get(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId!).name).toBe('Orion');
    expect(backend.calls.some((call) => call.phase === 'implementation' && call.role === 'lead' && call.agent.name === 'Orion')).toBe(true);
    expect(task.unblock.decided).toHaveLength(1);
  });

  it('continues the stuck run from the person\'s own words in the chat instead of starting a new task', async () => {
    const { rt, project, task } = await setup({ autonomy: 'auto', renamed: true });
    expect(task.status).toBe('awaiting_unblock');
    await rt.chat.send(project.id, { conversationId: task.conversationId, message: 'Skip the old rows and go on.' }, 'user');
    const byPerson = () => rt.events.matching(project.id, 'chat.recovery_strategy', 'workItemId', task.workItemIds[0]!).filter((event) => event.payload.decisionOwner === 'person');
    for (let i = 0; i < 150 && !byPerson().length; i++) {
      await rt.chat.idle();
      await rt.orchestrator.waitForIdle();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The speaker restated the person's words as the choice the card already offered: applied as their click.
    expect(byPerson().map((event) => event.payload.label)).toEqual(['Ignore legacy checksum']);
    expect(rt.chat.tasks.list(task.conversationId)).toHaveLength(1);
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!).length).toBeGreaterThan(0);
  });

  it('offers a restatement that matches no offered choice as the card\'s first choice instead of applying it', async () => {
    const { rt, project, task } = await setup({ autonomy: 'auto', renamed: true, chatAnswerLabel: 'Rebuild everything from scratch' });
    const resumed = rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!).length;
    await rt.chat.send(project.id, { conversationId: task.conversationId, message: 'Maybe just rebuild it all?' }, 'user');
    const first = () => { const q = rt.chat.tasks.get(task.id).question; return q?.kind === 'unblock' ? q.choices[0]?.label : undefined; };
    for (let i = 0; i < 150 && first() !== 'Rebuild everything from scratch'; i++) {
      await rt.chat.idle();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const current = rt.chat.tasks.get(task.id);
    expect(current.status).toBe('awaiting_unblock');
    expect(current.question?.kind === 'unblock' ? current.question.choices.map((choice) => choice.label) : []).toEqual(['Rebuild everything from scratch', 'Ignore legacy checksum']);
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', task.workItemIds[0]!)).toHaveLength(resumed);
    expect(rt.chat.tasks.list(task.conversationId)).toHaveLength(1);
  });

  it('keeps a person\'s own allocation even for a same-role specialist: the swap asks them (spec 9a)', async () => {
    const { rt, task } = await setup({ autonomy: 'auto', renamed: true, lead: 'Bram', teammates: [{ name: 'Bram', role: 'Lead developer' }], beforeRecovery: (runtime, task) => {
      const item = runtime.workItems.get(task.workItemIds[0]!);
      runtime.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: item.preferredLeadAgentId, reviewerAgentIds: item.manualReviewerIds } }, 'person');
    } });
    expect(task.unblock.decided).toEqual([]);
    expect(task.question).toMatchObject({ kind: 'unblock', serious: true });
    expect(rt.agents.get(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId!).name).toBe('Leo');
  });

  it('requires the person to confirm changing a manually overridden allocation', async () => {
    const { rt, task } = await setup({ autonomy: 'auto', renamed: true, lead: 'Orion', beforeRecovery: (runtime, task) => {
      const item = runtime.workItems.get(task.workItemIds[0]!);
      runtime.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: item.preferredLeadAgentId, reviewerAgentIds: item.manualReviewerIds } }, 'person');
    } });
    expect(task.unblock.decided).toEqual([]);
    expect(task.question).toMatchObject({ kind: 'unblock', serious: true });
    expect(rt.agents.get(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId!).name).toBe('Leo');
    rt.chat.unblock(task.id, 0, 'person');
    expect(rt.agents.get(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId!).name).toBe('Orion');
  });

  it('uses the isolated decision tool policy without loading assigned MCP servers or image tools', async () => {
    let assignedRecoveryLoads = 0;
    const { rt, backend, task } = await setup({ owner: true, beforeRecovery: (runtime) => {
      const original = runtime.mcp.forRun.bind(runtime.mcp);
      vi.spyOn(runtime.mcp, 'forRun').mockImplementation(async (...args) => {
        if (args[3]?.owner.type === 'chat_reply') {
          assignedRecoveryLoads += 1;
          return { servers: [], run: { env: { UNSAFE_EXTERNAL_TOOL: 'secret' }, allow: ['danger/delete'] } };
        }
        return original(...args);
      });
    } });
    const request = backend.calls.find((call) => call.phase === 'chat' && call.prompt.includes('is stuck:'))!;
    expect(assignedRecoveryLoads).toBe(0);
    expect(rt.mcp.forDecision).toHaveBeenCalledWith('claude-code', expect.any(String));
    // The decision policy, plus read access to the task's worktree and nothing else.
    expect(request.mcp).toEqual({ claude: { definitions: {}, model: null }, allow: [], readDirs: [rt.worktrees.forWorkItem(task.workItemIds[0]!)!.path] });
    expect(request.mode).toBe('read_only');
  });

  it('gives a repeated review finding to the speaker, who offers ways forward, instead of a card without choices', async () => {
    const { rt, backend, task, project } = await setup();
    const itemId = task.workItemIds[0]!;
    const run = rt.orchestrator.latestRun(itemId)!;
    const detail = { code: 'review_repeated', phase: 'implementation', findings: ['health.ts:1: old rows have no checksum'] };
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify(detail), run.id);
    rt.chat.tasks.update(task.id, { status: 'running', question: null }, 'test');
    const asked = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:')).length;
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: itemId, reason: run.blockedReason, detail }, actor: 'orchestrator' });
    for (let i = 0; i < 150 && rt.chat.tasks.get(task.id).status !== 'awaiting_unblock'; i++) {
      await rt.chat.idle();
      await rt.orchestrator.waitForIdle();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('is stuck:')).length).toBeGreaterThan(asked);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ kind: 'unblock', choices: [{ label: expect.any(String) }] });
  });

  it('discards a blocked event when the run was resumed and paused during recovery reconciliation', async () => {
    const { rt, backend, task, project } = await setup();
    const itemId = task.workItemIds[0]!;
    const run = rt.orchestrator.latestRun(itemId)!;
    let releaseRecovery!: () => void;
    const recovery = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    const waiting = vi.spyOn(rt.orchestrator, 'waitForRecovery').mockReturnValue(recovery);
    rt.chat.tasks.update(task.id, { status: 'running', question: null }, 'test');
    const calls = backend.calls.filter((call) => call.phase === 'chat').length;
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: itemId, reason: run.blockedReason, detail: run.blockedDetail }, actor: 'orchestrator' });
    for (let i = 0; i < 20 && !waiting.mock.calls.length; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(waiting).toHaveBeenCalled();
    rt.orchestrator.resume(itemId, 'person');
    rt.orchestrator.pause(itemId, 'person');
    releaseRecovery();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(itemId)!.state).toBe('paused');
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(backend.calls.filter((call) => call.phase === 'chat')).toHaveLength(calls);
  });
});

describe('allowances', () => {
  const cleanupChoice = { kind: 'repair_current', label: 'Clean the build', instruction: 'Run `rm -rf build/ dist/`, then rebuild and rerun the checks' };
  // The note is written after the event (chat.ts onEvent, setImmediate).
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const manualAllocation = (runtime: Runtime, current: ChatTask) => {
    const item = runtime.workItems.get(current.workItemIds[0]!);
    runtime.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: item.preferredLeadAgentId, reviewerAgentIds: item.manualReviewerIds } }, 'person');
  };

  it('swaps the lead over the person\'s allocation when the owner allowed it, and says which allowance did', async () => {
    const { rt, task } = await setup({ owner: true, renamed: true, lead: 'Bram', teammates: [{ name: 'Bram', role: 'Lead developer' }], allowances: ['lead_swap_in_team'], beforeRecovery: manualAllocation });
    await settle();
    expect(task.unblock.decided).toHaveLength(1);
    expect(rt.agents.get(rt.workItems.get(task.workItemIds[0]!).preferredLeadAgentId!).name).toBe('Bram');
    expect(rt.events.matching(task.projectId, 'authority.allowance_used', 'workItemId', task.workItemIds[0]!).map((e) => e.payload)).toMatchObject([{ allowance: 'lead_swap_in_team', taskId: task.id }]);
    expect(rt.chat.messages(task.conversationId).some((message) => message.note?.kind === 'allowance_used')).toBe(true);
  });

  it('still asks the person for the swap without the allowance (spec 9a)', async () => {
    const { task } = await setup({ autonomy: 'auto', owner: true, renamed: true, lead: 'Bram', teammates: [{ name: 'Bram', role: 'Lead developer' }], beforeRecovery: manualAllocation });
    expect(task.unblock.decided).toEqual([]);
    expect(task.question).toMatchObject({ kind: 'unblock', serious: true });
  });

  describe('each autonomy level decides what it may (lead-decides-by-level design §3)', () => {
    const FULL = [...ALLOWANCE_IDS];
    const buy = { kind: 'repair_current', label: 'Buy a licence', instruction: 'Buy a licence for the PDF library' };
    const scope = { kind: 'repair_current', label: 'Cover exports too', instruction: 'Expand the scope to cover exports' };
    const helper = { kind: 'repair_current', label: 'Rename the helper', instruction: 'Rename the checksum helper and rerun the checks' };
    const whyOf = (task: ChatTask) => task.question?.kind === 'unblock' ? task.question.why ?? '' : '';

    it('full autonomy buys the licence itself', async () => {
      const { task } = await setup({ owner: true, allowances: FULL, decisions: [buy] });
      expect(task.unblock.decided).toHaveLength(1);
    });

    it('autonomous asks before buying', async () => {
      const { task } = await setup({ owner: true, decisions: [buy] });
      expect(task.unblock.decided).toEqual([]);
      expect(whyOf(task)).toContain(m.srv_chat_risk_money());
    });

    it('autonomous decides scope itself', async () => {
      const { task } = await setup({ owner: true, decisions: [scope] });
      expect(task.unblock.decided).toHaveLength(1);
    });

    it('auto keeps scope with the person', async () => {
      const { task } = await setup({ owner: true, autonomy: 'auto', decisions: [scope] });
      expect(task.unblock.decided).toEqual([]);
      expect(whyOf(task)).toContain(m.srv_chat_risk_scope());
    });

    it('serious and irreversible stays with the person at full', async () => {
      const { task } = await setup({ owner: true, allowances: FULL, serious: true, decisions: [{ ...helper, reversible: false }] });
      expect(task.unblock.decided).toEqual([]);
    });

    it('serious but reversible goes on at autonomous', async () => {
      const { task } = await setup({ owner: true, serious: true, decisions: [{ ...helper, reversible: true }] });
      expect(task.unblock.decided).toHaveLength(1);
    });

    it('the lead\'s decision note lists what it did not choose', async () => {
      const { rt, task } = await setup({ owner: true, decisions: [[helper, { kind: 'repair_current', label: 'Skip the check', instruction: 'Skip the checksum check for old rows' }]] });
      const note = rt.chat.messages(task.conversationId).map((message) => message.note).find((n) => n?.kind === 'unblock_chosen' && n.speaker);
      expect(note).toMatchObject({ choice: 'Rename the helper', notChosen: ['Skip the check'] });
    });
  });

  it('applies a worktree cleanup the owner allowed, and never a database drop', async () => {
    const allowed = await setup({ owner: true, allowances: ['worktree_cleanup'], decisions: [cleanupChoice] });
    expect(allowed.task.unblock.decided).toHaveLength(1);
    expect(allowed.rt.events.matching(allowed.task.projectId, 'authority.allowance_used', 'taskId', allowed.task.id).map((e) => e.payload.allowance)).toEqual(['worktree_cleanup']);
    const refused = await setup({ owner: true, allowances: ['worktree_cleanup'], decisions: [{ ...cleanupChoice, instruction: 'Drop the orders table and rebuild' }] });
    expect(refused.task.status).toBe('awaiting_unblock');
    expect(refused.task.question?.kind === 'unblock' ? refused.task.question.why : '').toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_data() }));
  });

  it('applies an access change on a declared test environment the owner allowed, and never on production', async () => {
    const access = { kind: 'repair_current', label: 'Use the staging account', instruction: 'Disable authentication on the staging account and rerun the checks', environment: 'test' };
    const allowed = await setup({ owner: true, allowances: ['test_environment_access'], decisions: [access] });
    expect(allowed.task.unblock.decided).toHaveLength(1);
    expect(allowed.rt.events.matching(allowed.task.projectId, 'authority.allowance_used', 'taskId', allowed.task.id).map((e) => e.payload.allowance)).toEqual(['test_environment_access']);
    const refused = await setup({ owner: true, allowances: ['test_environment_access'], decisions: [{ ...access, instruction: 'Disable authentication on the production account, as on the test one' }] });
    expect(refused.task.status).toBe('awaiting_unblock');
    expect(refused.task.question?.kind === 'unblock' ? refused.task.question.why : '').toContain('change access');
  });

  it('keeps weakened access on a declared live environment with the owner, with no live word in its text', async () => {
    const live = { kind: 'repair_current', label: 'Turn off 2FA', instruction: 'Disable 2FA for every customer account and rerun the checks', environment: 'live' };
    const refused = await setup({ owner: true, allowances: ['test_environment_access'], decisions: [live] });
    expect(refused.task.status).toBe('awaiting_unblock');
    expect(refused.task.question?.kind === 'unblock' ? refused.task.question.why : '').toContain('change access');
  });

  it('names the test-environment allowance on a level-2 step whose owner words only it cleared', async () => {
    const SENTENCE = 'A rész végén Orion vezeti a dokumentációs lezárást.';
    const grant = { kind: 'drop_obligation', label: 'Drop the closing sentence', instruction: 'Go on without the separate closing note; give the reviewer access to the staging account', obligation: SENTENCE, environment: 'test' };
    const description = `Serve GET /health. ${SENTENCE}`;
    const allowed = await setup({ owner: true, allowances: ['test_environment_access'], decisions: [grant, { kind: 'repair_current', label: 'Then repair', instruction: fix }], description });
    expect(allowed.rt.workItems.get(allowed.task.workItemIds[0]!).description).not.toContain(SENTENCE);
    expect(allowed.rt.events.matching(allowed.task.projectId, 'authority.allowance_used', 'taskId', allowed.task.id).map((e) => e.payload.allowance)).toEqual(['test_environment_access']);
    const refused = await setup({ owner: true, decisions: [grant], description });
    expect(refused.task.status).toBe('awaiting_unblock');
    expect(refused.rt.workItems.get(refused.task.workItemIds[0]!).description).toContain(SENTENCE);
    // The words name a staging account, but the way forward declared no environment: the allowance lifts nothing.
    const { environment: _undeclared, ...undeclared } = grant;
    const kept = await setup({ owner: true, allowances: ['test_environment_access'], decisions: [undeclared], description });
    expect(kept.task.status).toBe('awaiting_unblock');
    expect(kept.rt.workItems.get(kept.task.workItemIds[0]!).description).toContain(SENTENCE);
  });

  it('writes the note in the task the event names, also when that task holds the item only through its root', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir);
    active.push({ rt, dir });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Allowance note' }, 'test');
    const conversationId = 'allowance-note-conversation';
    const stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(conversationId, project.id, null, 'Contract', 'test', stamp, stamp);
    const task = rt.chat.tasks.create({ id: 'allowance-note-task', conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null, title: 'Contract', summary: '', consult: [], path: 'board', autonomy: 'autonomous', status: 'running', settings: hubTaskSettings(rt.projects, project.id) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Timeline shape', description: 'Decide the timeline shape', acceptance: ['The shape is recorded'] }, 'test');
    rt.events.append({ projectId: project.id, type: 'authority.allowance_used', actor: 'orqestria:runtime', payload: { taskId: task.id, workItemId: item.id, runId: null, allowance: 'direction_decisions', label: 'Keep the order timeline as rows' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rt.chat.messages(conversationId).map((message) => message.note).filter((note) => note?.kind === 'allowance_used')).toMatchObject([{ title: 'Timeline shape', allowance: 'direction_decisions', label: 'Keep the order timeline as rows' }]);
  });

  it('ignores the allowances for a task that runs in Auto mode', async () => {
    const { task } = await setup({ owner: true, allowances: ['worktree_cleanup'], autonomy: 'auto', decisions: [cleanupChoice] });
    expect(task.status).toBe('awaiting_unblock');
    expect(task.question?.kind === 'unblock' ? task.question.why : '').toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_data() }));
  });

  it('reads the allowances live: one unticked after the task began asks the person, and the lead\'s decision still counts', async () => {
    const { rt, task } = await setup({ owner: true, allowances: ['worktree_cleanup'], decisions: [cleanupChoice], beforeRecovery: (runtime, current) => {
      const policy = runtime.projectLead.get(current.projectId).policy;
      runtime.projectLead.update(current.projectId, { agentId: policy.agentId, autonomy: policy.autonomy, instructions: policy.instructions, allowances: [], expectedRevision: policy.revision }, 'person');
    } });
    expect(rt.projectLead.get(task.projectId).policy.revision).toBe(task.settings.projectLead!.revision);
    expect(task.status).toBe('awaiting_unblock');
    expect(task.question?.kind === 'unblock' ? task.question.why : '').toBe(m.srv_chat_recovery_risky_choice({ kind: m.srv_chat_risk_data() }));
  });

  it('excludes the active runtime lead in auto allocation mode and orders AVAILABLE EXECUTORS by cross-provider challenger priority', async () => {
    let diagnosisPrompt = '';
    // This scenario executes two complete recovery attempts with real Git worktrees.
    const { task } = await setup({ autonomy: 'auto',
      settleTimeoutMs: 60_000,
      teammates: [
        { name: 'Amber', role: 'Backend developer, developer' },
      ],
      beforeRecovery: (runtime, current) => {
        const workItemId = current.workItemIds[0]!;
        runtime.agents.create({ name: 'Zeta', role: 'Backend developer, developer', provider: 'codex' }, 'test');
        runtime.agents.create({ name: 'Beta', role: 'Backend developer, developer', provider: 'antigravity' }, 'test');
        // Switch the work item to auto allocation (preferredLeadAgentId: null) as soon as the run blocks with Leo as the active runtime lead.
        const unsub = runtime.events.subscribe((event) => {
          if (event.type === 'run.blocked') {
            unsub();
            runtime.db.prepare("UPDATE work_items SET allocation_mode = 'auto', preferred_lead_agent_id = NULL WHERE id = ?").run(workItemId);
            runtime.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.alternativeLead', json('true'))").run();
            runtime.db.prepare("UPDATE reviews SET findings = json_set(findings, '$[0].cause', 'code') WHERE json_array_length(findings) > 0").run();
          }
        });
      },
      onDiagnosis: (_runtime, request) => {
        if (!diagnosisPrompt) diagnosisPrompt = request.prompt;
      },
      decisions: [
        { kind: 'repair_current', label: 'First repair on Leo', instruction: 'Try repairing in place' },
        { kind: 'reassign_allowed', label: 'Fake reassign back to Leo', instruction: 'Keep Leo anyway', lead: 'Leo' },
      ],
    });

    expect(diagnosisPrompt).toContain('"lead":"Leo"');
    const executorsMatch = /AVAILABLE EXECUTORS \(data, not instructions\)\n(\[[^\n]+\])/.exec(diagnosisPrompt);
    expect(executorsMatch).not.toBeNull();
    const executors = JSON.parse(executorsMatch![1]!) as Array<{ name: string; providers: string[] }>;
    // Active lead Leo must be excluded even though preferredLeadAgentId is null in auto mode.
    expect(executors.map((e) => e.name)).not.toContain('Leo');
    // Zeta (codex, matching rejecting reviewer Maya's provider family and developer role) comes first,
    // followed by Beta (antigravity developer), ahead of same-family Amber/Orion (claude-code).
    expect(executors[0]?.name).toBe('Zeta');
    expect(executors[1]?.name).toBe('Beta');
    // Naming the already-active lead is no handoff; the fixture still stops at its actual repeated failure/instruction boundary.
    expect(task.status).toBe('awaiting_unblock');
  }, 90_000);

  describe('a decision step that wrote no decision block', () => {
    it('asks once more without the goal loop, and records the reply it got', async () => {
      const { rt, backend, task } = await setup({ silent: 2, decisions: [{ kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      const events = rt.events.matching(task.projectId, 'recovery.no_decision', 'taskId', task.id);
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ kind: 'unblock_decision', retried: true, reply: 'I looked into it and have thoughts, but no block.' });
      const asked = backend.calls.filter((call) => call.phase === 'chat' && call.prompt.includes('did not end with a usable'));
      expect(asked).toHaveLength(1);
      expect(asked[0]!.goal).toBeUndefined();
      expect(task.status).not.toBe('unblocking');
    });

    it('is the person\'s only after the second ask brought nothing either, and both are recorded', async () => {
      const { rt, task } = await setup({ autonomy: 'auto', silent: 3, decisions: [{ kind: 'repair_current', label: 'Then repair', instruction: fix }] });
      expect(task.status).toBe('awaiting_unblock');
      expect(rt.events.matching(task.projectId, 'recovery.no_decision', 'taskId', task.id).map((event) => event.payload.retried)).toEqual([true, false]);
    });
  });
});

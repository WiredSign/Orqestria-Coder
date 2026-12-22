import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { adapters } from '@orqestria/providers';
import type { Agent } from '../src/agents.ts';
import type { WaitingProvider } from '../src/blockReasons.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { GOALS_KEY } from '../src/knowledge.ts';
import type { ExpertConsultBinding } from '../src/orchestrator.ts';
import type { Project } from '../src/projects.ts';
import type { HarnessSource } from '../src/learning/harnessUsage.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import type { ExpertContextLevel } from '../src/workflow/expertContext.ts';
import { expertQuestionFingerprint, type ExpertConsultRecord } from '../src/workflow/expertMcp.ts';
import { fakeListModels, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const FIRST_QUESTION = 'Which existing assertion proves a saved profile survives reload?';
const SECOND_QUESTION = 'Which existing assertion proves concurrent profile writes remain ordered?';
const ANSWER = 'Use the existing persistence assertion and verify the stored value after reload.';
const GOAL = 'GOAL_SENTINEL: users retain the profile after a restart.';
const resources: Runtime[] = [];

afterEach(async () => {
  for (const rt of resources.splice(0)) {
    rt.chat.stop();
    rt.orchestrator.stop();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  vi.restoreAllMocks();
  // Every fixture database, repository and attachment is deliberately retained.
});

/** The production lifecycle helpers are used without starting timers or a real provider. */
interface RecoveryJob {
  project: Project;
  conversationId: string;
  messageId: string;
  agent: Agent;
  provider: Agent['provider'];
  model: string | null;
  effort: string | null;
  prompt: string;
  promptSkills?: HarnessSource[];
  actor: string;
  autonomy: ChatTask['autonomy'];
  guest: boolean;
  expertConsult?: ExpertConsultBinding | null;
  step: { recovery?: import('../src/runRecovery.ts').RecoveryBinding; taskId: string; kind: 'unblock_view'; attempt: number; projectLeadRevision: number };
}
interface RecoveryLifecycle {
  park(job: RecoveryJob, providers: WaitingProvider[]): void;
  parkForLicence(job: RecoveryJob): void;
  waitingJob(messageId: string): RecoveryJob;
  resumeWaitingReplies(provider?: string, options?: { licence?: boolean }): void;
  reply(job: RecoveryJob): Promise<void>;
  recoveryPrompt(project: Project, agent: Agent, task: ChatTask, instruction: string, sources: HarnessSource[]): string;
  runStep(task: ChatTask, agent: Agent | null, kind: 'unblock_view', instruction: string, invitedBy: string | null, actor: string): Promise<void>;
}
const lifecycle = (rt: Runtime) => rt.chat as unknown as RecoveryLifecycle;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic recovery did not settle within five seconds')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function setup(script: ScriptFn = () => ({ answer: ANSWER, processStarted: true }), options: { pinned?: boolean; contextWindow?: number; withSibling?: boolean } = {}) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  resources.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Expert recovery fixture' }, 'test');
  const owner = rt.agents.create({ name: 'Roadmap owner', role: 'Project lead', provider: 'claude-code' }, 'test');
  const lead = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code' }, 'test');
  const expert = rt.agents.create({ name: 'Specialist', role: 'Persistence specialist', provider: options.pinned ? 'codex' : 'claude-code',
    preferredModel: options.pinned ? 'gpt-6-luna' : null, fallbackModels: [],
    ...(options.pinned ? { modelSelection: 'manual' as const } : {}) }, 'test');
  if (options.pinned) {
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => ({
      ...(provider === 'codex'
        ? { provider: 'codex' as const, source: 'live' as const, models: ['gpt-6-luna'], options: [{ id: 'gpt-6-luna', label: 'Synthetic text-only model', efforts: [], defaultEffort: null, inputModalities: ['text'], contextWindow: options.contextWindow ?? 50_000 }] }
        : await fakeListModels!(adapters[provider as Agent['provider']], dir)),
      checkedAt: new Date().toISOString(),
    }));
  }
  rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'OWNER_MANDATE_EXCLUDED', expectedRevision: 0 }, 'person');
  const root = options.withSibling ? rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Persistent profiles', acceptance: ['Profiles remain correct after reload'] }, 'test') : null;
  const created = rt.workItems.create({ projectId: project.id, ...(root ? { parentId: root.id } : {}), type: 'task', template: 'dynamic', title: 'Keep the profile',
    description: 'TASK_HISTORY_EXCLUDED: persist the agreed profile in the existing format.', acceptance: ['Saved profile survives reload'],
    preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
  const sibling = root ? rt.workItems.create({ projectId: project.id, parentId: root.id, type: 'task', template: 'dynamic', title: 'Order profile writes',
    acceptance: ['Concurrent profile writes remain ordered'], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test') : null;
  if (root) rt.db.prepare("UPDATE work_items SET template='dynamic' WHERE id=?").run(root.id);
  const task = rt.chat.ensureDynamicBinding(created.id, 'test')!;
  const item = rt.workItems.get(created.id);
  rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals', content: GOAL, provenance: { source: 'agent_draft' }, actor: 'test' });
  rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'ROADMAP_SENTINEL: durable profiles', description: 'The agreed profile remains available after a restart.' }, 'test');
  const runId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,created_at,updated_at)
    VALUES (?,?,?,'dynamic','["dynamic"]','blocked',?,1,?,?,?)`)
    .run(runId, project.id, item.id, JSON.stringify({ maxExecutions: item.dynamicContract!.maxExecutions }), JSON.stringify(item.dynamicContract), at, at);
  rt.db.prepare("UPDATE work_items SET state='blocked' WHERE id=?").run(item.id);
  // Chat completion is the boundary under test. Avoid launching a new writing run after an answer.
  vi.spyOn(rt.orchestrator, 'resume').mockImplementation(() => {
    rt.db.prepare("UPDATE runs SET state='active' WHERE id=?").run(runId);
    return rt.orchestrator.getRun(runId);
  });
  return { rt, backend, project, owner, lead, expert, item, task, runId, sibling: sibling ? rt.workItems.get(sibling.id) : null };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

function pendingQuestion(fixture: Fixture, question = FIRST_QUESTION, contextLevel?: ExpertContextLevel, attemptNumber = 1): ExpertConsultBinding {
  const { rt, project, item, expert, lead, runId } = fixture;
  const attemptId = randomUUID(), leadExecutionId = randomUUID(), consultId = randomUUID(), at = new Date().toISOString();
  const detail = { code: 'lead_question' as const, phase: 'dynamic' as const, agent: expert.name, class: 'technical' as const,
    role: 'opinion' as const, question, questionId: `profile-question-${attemptNumber}`, ...(contextLevel ? { contextLevel } : {}) };
  const consult: ExpertConsultRecord = { id: consultId, expertAgentId: expert.id, agent: expert.name, leadExecutionId, role: 'opinion',
    question, questionId: detail.questionId, questionFingerprint: expertQuestionFingerprint(question), round: 1, source: 'fallback', outcome: 'deferred', startedAt: at, durationMs: 0,
    ...(contextLevel ? { contextLevel } : {}) };
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at)
    VALUES (?,?,'dynamic',?,'failed',?,?,?,?)`)
    .run(attemptId, runId, attemptNumber, lead.id, JSON.stringify({ leadQuestion: detail, dynamicConsults: [consult] }), at, at);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,answer,started_at,finished_at)
    VALUES (?,?,?,?,?,'lead','claude-code','workspace_write',?,'succeeded',?,?,?)`)
    .run(leadExecutionId, project.id, runId, attemptId, lead.id, `fixture-lead-${attemptNumber}`, question, at, at);
  rt.db.prepare("UPDATE runs SET state='blocked',blocked_reason=?,blocked_detail=? WHERE id=?").run(question, JSON.stringify(detail), runId);
  rt.events.append({ projectId: project.id, type: 'run.blocked', actor: 'orchestrator',
    payload: { runId, workItemId: item.id, state: 'blocked', reason: question, detail } });
  const task = rt.chat.tasks.get(fixture.task.id);
  rt.chat.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: {
    workItemId: item.id, stage: 'lead_question', ask: [{ agent: expert.name, question }], next: 0, reason: question, lead: lead.name,
  } } }, 'test');
  return { workItemId: item.id, runId, attemptId, consultId, expertAgentId: expert.id };
}

function ordinaryRecovery(fixture: Fixture, stage: 'diagnosis' | 'views'): void {
  const at = new Date().toISOString();
  const detail = { code: 'review_stagnation', phase: 'dynamic', findings: ['Reload proof is still missing'] };
  fixture.rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,'dynamic',2,'failed',?,'{}',?,?)")
    .run(randomUUID(), fixture.runId, fixture.lead.id, at, at);
  fixture.rt.db.prepare("UPDATE runs SET state='blocked',blocked_reason=?,blocked_detail=? WHERE id=?")
    .run(detail.findings[0]!, JSON.stringify(detail), fixture.runId);
  fixture.rt.events.append({ projectId: fixture.project.id, type: 'run.blocked', actor: 'orchestrator',
    payload: { runId: fixture.runId, workItemId: fixture.item.id, state: 'blocked', reason: detail.findings[0], detail } });
  const task = fixture.rt.chat.tasks.get(fixture.task.id);
  fixture.rt.chat.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: {
    workItemId: fixture.item.id, stage, ask: stage === 'views' ? [{ agent: fixture.expert.name, question: 'What evidence would resolve this review finding?' }] : [], next: 0, reason: detail.findings[0]!,
  } } }, 'test');
}

function replyJob(fixture: Fixture, binding?: ExpertConsultBinding): RecoveryJob {
  const { rt, project, expert, task } = fixture;
  const messageId = randomUUID();
  rt.db.prepare(`INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,content,status,provider,model,effort,task_id,created_at)
    VALUES (?,?,'assistant',?,?,'','running',?,?,NULL,?,?)`)
    .run(messageId, task.conversationId, expert.name, expert.id, expert.provider, expert.preferredModel, task.id, new Date().toISOString());
  rt.events.append({ projectId: project.id, type: 'chat.message_posted', actor: 'test',
    payload: { conversationId: task.conversationId, messageId, agentId: expert.id, invitedBy: fixture.lead.name, taskId: task.id, step: 'unblock_view' } });
  const recovery = rt.chat.tasks.get(task.id).unblock.current?.stage === 'views'
    ? rt.orchestrator.beginRecovery(fixture.item.id, { taskId: task.id, messageId, kind: 'unblock_view', projectLeadRevision: 1 }, 'test') : undefined;
  return { project, conversationId: task.conversationId, messageId, agent: expert, provider: expert.provider, model: expert.preferredModel,
    effort: null, promptSkills: [], prompt: binding ? '' : `LEGACY_HISTORY_EXCLUDED\n${fixture.item.description}`, actor: 'test', autonomy: 'autonomous', guest: true,
    ...(binding ? { expertConsult: binding } : {}), step: { ...(recovery ? { recovery } : {}), taskId: task.id, kind: 'unblock_view', attempt: 0, projectLeadRevision: 1 } };
}
function consult(fixture: Fixture, binding: ExpertConsultBinding): ExpertConsultRecord {
  const attempt = fixture.rt.orchestrator.attempts(binding.runId).find(value => value.id === binding.attemptId)!;
  return (attempt.selection.dynamicConsults as ExpertConsultRecord[]).find(value => value.id === binding.consultId)!;
}
const waiting: WaitingProvider[] = [{ provider: 'claude-code', hold: 'quota', until: '2099-01-01T00:00:00.000Z' }];

describe('Dynamic expert context across durable Hub recovery', () => {
  it.each(['live', 'resumed', 'legacy', 'unchanged'] as const)('checks ordinary recovery initial sources at final admission: %s', async mode => {
    const fixture = await setup();
    const { rt, project, expert, backend } = fixture;
    pendingQuestion(fixture); ordinaryRecovery(fixture, 'views');
    const skill = rt.skills.create({ name: 'Security method', description: '', body: 'RECOVERY_METHOD', projectId: project.id }, 'test');
    rt.skills.assign({ skillId: skill.id, agentId: expert.id, mode: 'mandatory' }, 'test');
    const job = replyJob(fixture); job.expertConsult = null;
    job.prompt = lifecycle(rt).recoveryPrompt(project, expert, rt.chat.tasks.get(fixture.task.id), 'Check evidence.', job.promptSkills!);
    if (mode === 'legacy') delete job.promptSkills;
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    let waited = false;
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args); waited = true;
      if (mode !== 'unchanged') rt.skills.deactivate(project.id, skill.id, 'test');
      return release;
    });
    const before = rt.orchestrator.getRun(fixture.runId).executionCount;
    if (mode === 'live' || mode === 'unchanged') await bounded(lifecycle(rt).reply(job));
    else {
      lifecycle(rt).park(job, waiting);
      const restored = lifecycle(rt).waitingJob(job.messageId);
      rt.db.prepare("UPDATE chat_messages SET status='running' WHERE id=?").run(job.messageId);
      await bounded(lifecycle(rt).reply(restored));
    }
    if (mode === 'unchanged') {
      expect(backend.calls).toHaveLength(1); expect(backend.calls[0]!.prompt).toContain('RECOVERY_METHOD');
    } else {
      if (mode !== 'legacy') expect(waited).toBe(true);
      expect(backend.calls).toHaveLength(0);
      expect(rt.orchestrator.getRun(fixture.runId).executionCount).toBe(before);
      expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(e => e.type === 'harness.receipt')).toEqual([]);
    }
  });

  it.each(['changed', 'unchanged'] as const)('checks direct expert after its provider wait: %s', async mode => {
    const fixture = await setup(undefined, { pinned: true });
    const { rt, project, expert, backend, item } = fixture;
    const skill = rt.skills.create({ name: 'Direct expert method', description: '', body: 'DIRECT_METHOD', projectId: project.id }, 'test');
    rt.skills.assign({ skillId: skill.id, agentId: expert.id, mode: 'mandatory' }, 'test');
    const binding = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    const worktree = await rt.worktrees.create(item.id, { actor: 'test' });
    const original = consult(fixture, binding);
    rt.db.prepare("UPDATE runs SET state='active' WHERE id=?").run(binding.runId);
    rt.db.prepare("UPDATE phase_attempts SET state='executing',selection=json_set(selection,'$.dynamicConsults[0].source','mcp','$.dynamicConsults[0].outcome','running') WHERE id=?").run(binding.attemptId);
    rt.db.prepare("UPDATE executions SET state='running' WHERE id=?").run(original.leadExecutionId);
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    let waited = false;
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args); waited = true;
      if (mode === 'changed') rt.skills.setTrust(skill.id, 'untrusted', 'test');
      return release;
    });
    const before = rt.orchestrator.getRun(binding.runId).executionCount;
    const result = await rt.orchestrator.executeExpert({ ...binding, projectId: project.id, leadAgentId: fixture.lead.id,
      leadExecutionId: original.leadExecutionId, taskFingerprint: roadmapTaskFingerprint(rt.workItems.get(item.id)), cwd: worktree.path,
      role: 'opinion', question: FIRST_QUESTION, questionId: original.questionId, contextLevel: 'question', round: 1, signal: new AbortController().signal });
    expect(waited).toBe(true);
    expect(backend.calls).toHaveLength(mode === 'unchanged' ? 1 : 0);
    expect(result.executionIds).toHaveLength(mode === 'unchanged' ? 1 : 0);
    if (mode === 'changed') expect(rt.orchestrator.getRun(binding.runId).executionCount).toBe(before);
  });

  it.each(['changed', 'unchanged'] as const)('checks Hub expert after its final model wait: %s', async mode => {
    const fixture = await setup(undefined, { pinned: true });
    const { rt, project, expert, backend } = fixture;
    const skill = rt.skills.create({ name: 'Expert method', description: '', body: 'EXPERT_METHOD', projectId: project.id }, 'test');
    rt.skills.assign({ skillId: skill.id, agentId: expert.id, mode: 'mandatory' }, 'test');
    const binding = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    let acquired = false, waited = false;
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => { const release = await acquire(...args); acquired = true; return release; });
    const models = vi.mocked(rt.providers.models).getMockImplementation()!;
    vi.spyOn(rt.providers, 'models').mockImplementation(async (...args) => {
      const result = await models(...args);
      if (acquired) { waited = true; if (mode === 'changed') rt.skills.update(skill.id, { body: 'CHANGED_EXPERT_SOURCE' }, 'test'); }
      return result;
    });
    const before = rt.orchestrator.getRun(fixture.runId).executionCount;
    await bounded(lifecycle(rt).reply(replyJob(fixture, binding)));
    expect(waited).toBe(true);
    expect(backend.calls).toHaveLength(mode === 'unchanged' ? 1 : 0);
    if (mode === 'changed') {
      expect(rt.orchestrator.getRun(fixture.runId).executionCount).toBe(before);
      expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(e => e.type === 'harness.receipt')).toEqual([]);
    }
  });

  it('rehydrates a legacy fallback and preserves its default goals context when parked again for a licence', async () => {
    const fixture = await setup();
    const binding = pendingQuestion(fixture);
    const job = replyJob(fixture); // Old versions persisted neither contextLevel nor expertConsult.
    const chat = lifecycle(fixture.rt);
    chat.park(job, waiting);
    const restored = chat.waitingJob(job.messageId);
    fixture.rt.db.prepare("UPDATE chat_messages SET status='running' WHERE id=?").run(job.messageId);
    chat.parkForLicence(restored);
    chat.resumeWaitingReplies(undefined, { licence: true });
    await bounded(fixture.rt.chat.idle());
    expect(fixture.backend.calls).toHaveLength(1);
    const request = fixture.backend.calls[0]!;
    const snapshot = consult(fixture, binding).contextSnapshot;
    expect(snapshot).toMatchObject({ level: 'goals', repository: 'none', prompt: request.prompt });
    expect(snapshot!.contentHash).toBe(createHash('sha256').update(request.prompt).digest('hex'));
    expect(request.prompt).toContain(GOAL);
    expect(request.prompt).toContain('ROADMAP_SENTINEL');
    expect(request.prompt).not.toContain('LEGACY_HISTORY_EXCLUDED');
    expect(request.prompt).not.toContain('TASK_HISTORY_EXCLUDED');
    expect(request.cwd).not.toBe(fixture.project.repoPath);
    expect(request.attachments).toEqual([]);
    expect(request.expertContext?.repository).toBe('none');
    expect(consult(fixture, binding).outcome).toBe('answered');
  });

  it('does not dispatch a parked Q1 after the same run has advanced to Q2 or close Q2 as failed', async () => {
    const fixture = await setup();
    const first = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    const job = replyJob(fixture, first);
    lifecycle(fixture.rt).park(job, waiting);
    // The board resumed Q1 and the next writing attempt has now asked Q2. Old records remain intact.
    const second = pendingQuestion(fixture, SECOND_QUESTION, 'question', 2);
    const executionsBefore = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    lifecycle(fixture.rt).resumeWaitingReplies('claude-code');
    await bounded(fixture.rt.chat.idle());
    expect.soft(fixture.backend.calls).toHaveLength(0);
    expect.soft(fixture.rt.orchestrator.getRun(fixture.runId)).toMatchObject({ state: 'blocked', executionCount: executionsBefore });
    expect.soft(consult(fixture, second)).toMatchObject({ outcome: 'deferred', question: SECOND_QUESTION });
    expect.soft(consult(fixture, second).answer).toBeUndefined();
    expect(fixture.rt.chat.tasks.get(fixture.task.id)).toMatchObject({ status: 'unblocking', unblock: { current: { ask: [{ question: SECOND_QUESTION }] } } });
  });

  it('does not rebind an older legacy Q1 wait to the newer Q2 consultation', async () => {
    const fixture = await setup();
    const first = pendingQuestion(fixture);
    const job = replyJob(fixture);
    const clock = Date.now();
    fixture.rt.db.prepare("UPDATE phase_attempts SET selection=json_set(selection,'$.dynamicConsults[0].startedAt',?) WHERE id=?")
      .run(new Date(clock - 120_000).toISOString(), first.attemptId);
    fixture.rt.db.prepare('UPDATE chat_messages SET created_at=? WHERE id=?').run(new Date(clock - 60_000).toISOString(), job.messageId);
    lifecycle(fixture.rt).park(job, waiting);
    const second = pendingQuestion(fixture, SECOND_QUESTION, 'goals', 2);
    const executionsBefore = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    lifecycle(fixture.rt).resumeWaitingReplies('claude-code');
    await bounded(fixture.rt.chat.idle());
    expect.soft(fixture.backend.calls).toHaveLength(0);
    expect.soft(fixture.rt.chat.message(job.messageId).status).toBe('cancelled');
    expect.soft(consult(fixture, second)).toMatchObject({ outcome: 'deferred', question: SECOND_QUESTION });
    expect.soft(consult(fixture, second).answer).toBeUndefined();
    expect(fixture.rt.orchestrator.getRun(fixture.runId)).toMatchObject({ state: 'blocked', executionCount: executionsBefore });
  });

  it('cancels a legacy Q1 wait when the task has moved into ordinary recovery diagnosis', async () => {
    const fixture = await setup();
    pendingQuestion(fixture);
    const job = replyJob(fixture);
    lifecycle(fixture.rt).park(job, waiting);
    // Board resume and a later ordinary review block must not turn Q1 into a generic view.
    ordinaryRecovery(fixture, 'diagnosis');
    const executionsBefore = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    lifecycle(fixture.rt).resumeWaitingReplies('claude-code');
    await bounded(fixture.rt.chat.idle());
    expect.soft(fixture.backend.calls).toHaveLength(0);
    expect.soft(fixture.rt.chat.message(job.messageId).status).toBe('cancelled');
    expect.soft(fixture.rt.orchestrator.getRun(fixture.runId).executionCount).toBe(executionsBefore);
    expect(fixture.rt.chat.tasks.get(fixture.task.id)).toMatchObject({ status: 'unblocking', unblock: { current: { stage: 'diagnosis', next: 0 } } });
  });

  it('does not classify a legacy Q1 wait from the intervening block of another child', async () => {
    const fixture = await setup(undefined, { withSibling: true });
    const first = pendingQuestion(fixture);
    const sibling = fixture.sibling!;
    const siblingRunId = randomUUID(), at = new Date().toISOString();
    const reason = 'Concurrent-write proof is missing';
    const detail = { code: 'review_stagnation', phase: 'dynamic', findings: [reason] };
    fixture.rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,dynamic_contract,blocked_reason,blocked_detail,created_at,updated_at)
      VALUES (?,?,?,'dynamic','["dynamic"]','blocked',?,1,?,?,?,?,?)`)
      .run(siblingRunId, fixture.project.id, sibling.id, JSON.stringify({ maxExecutions: sibling.dynamicContract!.maxExecutions }),
        JSON.stringify(sibling.dynamicContract), reason, JSON.stringify(detail), at, at);
    fixture.rt.db.prepare("UPDATE work_items SET state='blocked' WHERE id=?").run(sibling.id);
    // A is awaiting its specialist message while the Hub is busy; B blocks before A's message is posted.
    fixture.rt.events.append({ projectId: fixture.project.id, type: 'run.blocked', actor: 'orchestrator',
      payload: { runId: siblingRunId, workItemId: sibling.id, state: 'blocked', reason, detail } });
    const job = replyJob(fixture);
    lifecycle(fixture.rt).park(job, waiting);
    ordinaryRecovery(fixture, 'diagnosis');
    const executionsBefore = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    lifecycle(fixture.rt).resumeWaitingReplies('claude-code');
    await bounded(fixture.rt.chat.idle());
    expect.soft(fixture.backend.calls).toHaveLength(0);
    expect.soft(fixture.rt.chat.message(job.messageId).status).toBe('cancelled');
    expect.soft(fixture.rt.orchestrator.getRun(fixture.runId).executionCount).toBe(executionsBefore);
    expect.soft(fixture.rt.orchestrator.getRun(siblingRunId)).toMatchObject({ state: 'blocked', executionCount: 1 });
    expect.soft(consult(fixture, first)).toMatchObject({ outcome: 'deferred' });
    expect(fixture.rt.chat.tasks.get(fixture.task.id)).toMatchObject({ status: 'unblocking', unblock: { current: { workItemId: fixture.item.id, stage: 'diagnosis' } } });
  });

  it('runs an ordinary non-Dynamic lead question through the actual host runStep', async () => {
    const fixture = await setup();
    const item = fixture.rt.workItems.create({ projectId: fixture.project.id, type: 'task', template: 'small',
      title: 'An ordinary workflow question', acceptance: ['Existing behaviour remains available'], preferredLeadAgentId: fixture.lead.id }, 'test');
    const { dynamicRootItemId: _dynamicRootItemId, ...settings } = fixture.task.settings;
    const task = fixture.rt.chat.tasks.create({ ...fixture.task, id: randomUUID(), title: item.title, summary: item.description,
      settings, status: 'unblocking', originMessageId: null }, 'test');
    const current = fixture.rt.chat.tasks.update(task.id, { workItemIds: [item.id], unblock: { decided: [], current: {
      workItemId: item.id, stage: 'lead_question', ask: [{ agent: fixture.expert.name, question: FIRST_QUESTION }], next: 0, reason: FIRST_QUESTION, lead: fixture.lead.name,
    } } }, 'test');
    const runId = randomUUID(), at = new Date().toISOString();
    const detail = { code: 'lead_question', phase: 'implementation', agent: fixture.expert.name, question: FIRST_QUESTION };
    fixture.rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,blocked_detail,created_at,updated_at)
      VALUES (?,?,?,'small','["implementation"]','blocked','{"maxExecutions":10}',1,?,?,?,?)`)
      .run(runId, fixture.project.id, item.id, FIRST_QUESTION, JSON.stringify(detail), at, at);
    fixture.rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at)
      VALUES (?,?,'implementation',1,'failed',?,?,?,?)`)
      .run(randomUUID(), runId, fixture.lead.id, JSON.stringify({ leadQuestion: detail }), at, at);
    fixture.rt.db.prepare("UPDATE work_items SET state='blocked' WHERE id=?").run(item.id);
    vi.mocked(fixture.rt.orchestrator.resume).mockImplementation(() => {
      fixture.rt.db.prepare("UPDATE runs SET state='active' WHERE id=?").run(runId);
      return fixture.rt.orchestrator.getRun(runId);
    });
    await lifecycle(fixture.rt).runStep(current, fixture.expert, 'unblock_view', 'Answer the ordinary lead question.', fixture.lead.name, 'test');
    await bounded(fixture.rt.chat.idle());
    expect(item.dynamicContract).toBeNull();
    expect(fixture.backend.calls).toHaveLength(1);
    expect(fixture.backend.calls[0]!.expertContext).toBeUndefined();
    expect(fixture.rt.chat.messages(task.conversationId).find(message => message.taskId === task.id && message.role === 'assistant'))
      .toMatchObject({ status: 'done', content: ANSWER });
  });

  it('still runs a new generic recovery view after an earlier lead-question consultation', async () => {
    const fixture = await setup();
    const first = pendingQuestion(fixture);
    ordinaryRecovery(fixture, 'views');
    const job = replyJob(fixture);
    job.prompt = 'Assess the missing reload proof for the current recovery diagnosis.';
    lifecycle(fixture.rt).park(job, waiting);
    lifecycle(fixture.rt).resumeWaitingReplies('claude-code');
    await bounded(fixture.rt.chat.idle());
    const request = fixture.backend.calls.find(call => call.agent.id === fixture.expert.id);
    expect(request).toBeDefined();
    expect(request!.prompt).toContain(job.prompt);
    expect(request!.expertContext).toBeUndefined();
    expect(fixture.rt.chat.message(job.messageId)).toMatchObject({ status: 'done', content: ANSWER });
    expect(consult(fixture, first)).toMatchObject({ outcome: 'deferred' });
    expect(consult(fixture, first).contextSnapshot).toBeUndefined();
  });

  it('preserves an explicit generic marker across provider and licence wait roundtrips', async () => {
    const fixture = await setup();
    pendingQuestion(fixture);
    ordinaryRecovery(fixture, 'views');
    const job = replyJob(fixture);
    job.expertConsult = null;
    job.prompt = 'Assess the current ordinary recovery finding.';
    const chat = lifecycle(fixture.rt);
    chat.park(job, waiting);
    const restored = chat.waitingJob(job.messageId);
    expect(restored.expertConsult).toBeNull();
    fixture.rt.db.prepare("UPDATE chat_messages SET status='running' WHERE id=?").run(job.messageId);
    chat.parkForLicence(restored);
    expect(chat.waitingJob(job.messageId).expertConsult).toBeNull();
    chat.resumeWaitingReplies(undefined, { licence: true });
    await bounded(fixture.rt.chat.idle());
    expect(fixture.rt.chat.message(job.messageId)).toMatchObject({ status: 'done', content: ANSWER });
    expect(fixture.backend.calls.find(call => call.agent.id === fixture.expert.id)).toMatchObject({ prompt: expect.stringContaining(job.prompt) });
    expect(fixture.backend.calls.find(call => call.agent.id === fixture.expert.id)!.expertContext).toBeUndefined();
  });

  it('does not attach a late generic view to a newly current Q2 lead question', async () => {
    const started = deferred<void>(), finish = deferred<void>();
    const fixture = await setup(async () => { started.resolve(); await finish.promise; return { answer: 'OLD_GENERIC_ANSWER', processStarted: true }; });
    pendingQuestion(fixture);
    ordinaryRecovery(fixture, 'views');
    const job = replyJob(fixture);
    job.expertConsult = null;
    job.prompt = 'Assess the ordinary recovery finding.';
    const replying = lifecycle(fixture.rt).reply(job);
    await bounded(started.promise);
    const second = pendingQuestion(fixture, SECOND_QUESTION, 'question', 3);
    const executionsBefore = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    finish.resolve();
    await bounded(replying);
    expect(fixture.backend.calls).toHaveLength(1);
    expect(fixture.rt.chat.message(job.messageId).status).toBe('cancelled');
    expect(consult(fixture, second)).toMatchObject({ outcome: 'deferred', question: SECOND_QUESTION });
    expect(consult(fixture, second).answer).toBeUndefined();
    expect(fixture.rt.orchestrator.getRun(fixture.runId)).toMatchObject({ state: 'blocked', executionCount: executionsBefore });
    expect(fixture.rt.chat.tasks.get(fixture.task.id)).toMatchObject({ status: 'unblocking', unblock: { current: { stage: 'lead_question', ask: [{ question: SECOND_QUESTION }] } } });
  });

  it('discards a Q1 answer that arrives after Q2 became current without attaching its answer to Q2', async () => {
    const started = deferred<void>(), finish = deferred<void>();
    const fixture = await setup(async () => { started.resolve(); await finish.promise; return { answer: 'OLD_Q1_ANSWER', processStarted: true }; });
    const first = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    fixture.rt.db.prepare("UPDATE phase_attempts SET selection=json_set(selection,'$.dynamicConsults[0].startedAt',?) WHERE id=?")
      .run(new Date(Date.now() - 10_000).toISOString(), first.attemptId);
    const job = replyJob(fixture, first);
    const replying = lifecycle(fixture.rt).reply(job);
    await bounded(started.promise);
    const second = pendingQuestion(fixture, SECOND_QUESTION, 'question', 2);
    finish.resolve();
    await bounded(replying);
    expect(fixture.backend.calls).toHaveLength(1);
    expect.soft(consult(fixture, first).outcome).toBe('cancelled');
    expect.soft(consult(fixture, first).durationMs).toBeGreaterThanOrEqual(10_000);
    expect.soft(consult(fixture, second)).toMatchObject({ outcome: 'deferred', question: SECOND_QUESTION });
    expect.soft(consult(fixture, second).answer).toBeUndefined();
    expect.soft(fixture.rt.orchestrator.getRun(fixture.runId).state).toBe('blocked');
    expect(fixture.rt.chat.tasks.get(fixture.task.id)).toMatchObject({ status: 'unblocking', unblock: { current: { ask: [{ question: SECOND_QUESTION }] } } });
  });

  it('uses a pinned text-only model for a question even when the conversation has an earlier image', async () => {
    const fixture = await setup(undefined, { pinned: true });
    const userMessageId = randomUUID();
    fixture.rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES (?,?,'user','person','Earlier image context','done',?)")
      .run(userMessageId, fixture.task.conversationId, new Date().toISOString());
    const image = await fixture.rt.attachments.upload(fixture.project.id, { name: 'earlier.png', mime: 'image/png',
      bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1cAAAAASUVORK5CYII=', 'base64') }, 'test');
    fixture.rt.attachments.link([image.id], 'chat_message', userMessageId);
    const binding = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    await bounded(lifecycle(fixture.rt).reply(replyJob(fixture, binding)));
    expect(fixture.backend.calls).toHaveLength(1);
    expect(fixture.backend.calls[0]).toMatchObject({ model: 'gpt-6-luna', attachments: [], expertContext: { repository: 'none' } });
    expect(fixture.backend.calls[0]!.prompt).not.toContain('Earlier image context');
    expect(consult(fixture, binding)).toMatchObject({ outcome: 'answered', contextSnapshot: { level: 'question' } });
  });

  it('checks the prepared goals prompt size before spending an execution on an insufficient pinned model', async () => {
    const fixture = await setup(undefined, { pinned: true, contextWindow: 1000 });
    fixture.rt.knowledge.writeRevision({ projectId: fixture.project.id, canonicalKey: GOALS_KEY, docType: 'spec', title: 'Project goals',
      content: `${GOAL}\n${'Detailed agreed goal. '.repeat(800)}`, provenance: { source: 'agent_draft' }, actor: 'test' });
    const binding = pendingQuestion(fixture, FIRST_QUESTION, 'goals');
    const before = fixture.rt.orchestrator.getRun(fixture.runId).executionCount;
    const job = replyJob(fixture, binding);
    await bounded(lifecycle(fixture.rt).reply(job));
    expect(fixture.backend.calls).toHaveLength(0);
    expect(consult(fixture, binding).contextSnapshot!.prompt.length).toBeGreaterThan(4000);
    expect(fixture.rt.orchestrator.getRun(fixture.runId).executionCount).toBe(before);
    expect(fixture.rt.events.matching(fixture.project.id, 'chat.task_step_dispatched', 'messageId', job.messageId)).toHaveLength(0);
  });
});


describe('expert source-bound skill preparation', () => {
  it.each(['body', 'assignment', 'activation', 'question'] as const)('rejects a prepared consultation after its %s changes', async change => {
    const fixture = await setup();
    const { rt, project, expert } = fixture;
    const method = rt.skills.create({ name: 'Independent method', body: 'ORIGINAL_METHOD', description: '', projectId: project.id }, 'test');
    rt.skills.setAgents(method.id, [expert.id], 'test');
    rt.skills.assign({ skillId: method.id, agentId: expert.id, mode: 'mandatory' }, 'test');
    const binding = pendingQuestion(fixture, FIRST_QUESTION, 'question');
    const original = rt.orchestrator.prepareExpertConsultation(binding);
    if (change === 'body') rt.skills.update(method.id, { body: 'CHANGED_METHOD' }, 'test');
    if (change === 'assignment') rt.skills.assign({ skillId: method.id, agentId: expert.id, mode: 'disabled' }, 'test');
    if (change === 'activation') rt.skills.deactivate(project.id, method.id, 'test');
    if (change === 'question') rt.db.prepare("UPDATE phase_attempts SET selection=json_set(selection,'$.dynamicConsults[0].question',?) WHERE id=?").run(SECOND_QUESTION, binding.attemptId);
    expect(() => rt.orchestrator.prepareExpertConsultation(binding)).toThrow();
    expect(consult(fixture, binding).contextSnapshot?.contentHash).toBe(original.snapshot.contentHash);
    expect(original.prompt).toContain('ORIGINAL_METHOD');
  });

  it.each(['question', 'goals'] as const)('shares mandatory methods and denies stale replay at %s level', async level => {
    const fixture = await setup();
    const { rt, project, expert, item } = fixture;
    const method = rt.skills.create({ name: 'Security boundary', body: 'OWN_METHOD_SENTINEL', description: '', projectId: project.id }, 'test');
    rt.skills.setAgents(method.id, [expert.id], 'test');
    rt.skills.assign({ skillId: method.id, agentId: expert.id, mode: 'mandatory' }, 'test');
    const pin = rt.skills.create({ name: 'Task-specific', body: 'PIN_SENTINEL', description: '', projectId: project.id }, 'test');
    rt.skills.setAgents(pin.id, [fixture.lead.id], 'test');
    rt.db.prepare('UPDATE work_items SET pinned_skill_ids=? WHERE id=?').run(JSON.stringify([pin.id]), item.id);
    const binding = pendingQuestion(fixture, FIRST_QUESTION, level);
    const prepared = rt.orchestrator.prepareExpertConsultation(binding);
    expect(prepared.prompt).toContain('OWN_METHOD_SENTINEL');
    expect(prepared.prompt).not.toContain('PIN_SENTINEL');
    expect(prepared.snapshot.skills).toContainEqual({ skillId: method.id, contentHash: method.contentHash, mode: 'mandatory', sourceChars: 19, deliveredChars: 19 });
    rt.skills.setTrust(method.id, 'untrusted', 'test');
    expect(() => rt.orchestrator.prepareExpertConsultation(binding)).toThrow();
  });
});

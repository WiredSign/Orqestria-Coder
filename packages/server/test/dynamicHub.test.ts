import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type { WorkItem } from '../src/workItems.ts';
import { extractDecisions, extractSpec, type ChatTask } from '../src/chatTasks.ts';
import { extractProposals } from '../src/chat.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { expertQuestionFingerprint, type ExpertConsultRecord } from '../src/workflow/expertMcp.ts';
import { AGENT_PROOF_RULE } from '../src/workflow/dynamicTasks.ts';
import { newLeadBudget, restartLeadExecutions, taskBudget } from '../src/projectLeadResources.ts';
import { previewCompletionSatisfied } from '../src/workflow/evidence.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of active.splice(0)) { await rt.chat.idle(); rt.close(); }
  // Fixture databases intentionally retained: this task has no permission to delete them.
});
const fence = (value: unknown) => '```orqestria-task-spec\n' + JSON.stringify(value) + '\n```';
const part = { title: 'Persist a profile', workflow: 'dynamic', description: 'Keep the agreed profile', acceptance: ['Saved profile survives reload'], lead: { agent: 'Leo' }, reviewers: [], weight: 'normal' };

describe('Dynamic Hub scope contract', () => {
  it('defaults an unspecified chat plan and its children to Dynamic', () => {
    const unspecified = { ...part, workflow: undefined };
    const parsed = extractSpec(fence({ ...unspecified, subtasks: [unspecified] }));
    expect(parsed.problem).toBeNull();
    expect(parsed.spec?.workflow).toBe('dynamic');
    expect(parsed.spec?.subtasks[0]?.workflow).toBe('dynamic');
  });

  it('keeps an explicitly selected ordinary workflow', () => {
    expect(extractSpec(fence({ ...part, workflow: 'spike' })).spec?.workflow).toBe('spike');
  });

  it('enforces Dynamic split boundaries even when the workflow is omitted', () => {
    const unspecified = { ...part, workflow: undefined };
    expect(extractSpec(fence({ ...unspecified, subtasks: [{ ...unspecified, subtasks: [unspecified] }] })).spec).toBeNull();
  });
  it('retains criterion-specific check plans without turning review into another acceptance criterion', () => {
    const checks = [[{ kind: 'test' }, { kind: 'review', role: 'persistence', confirm: 'Saved profile survives reload' }]];
    const parsed = extractSpec(fence({ ...part, acceptanceChecks: checks, subtasks: [] }));
    expect(parsed.spec?.acceptance).toEqual(part.acceptance);
    expect(parsed.spec?.acceptanceChecks).toEqual(checks);
  });

  it('rejects nested Dynamic tasks instead of silently dropping their descendants', () => {
    const parsed = extractSpec(fence({ ...part, subtasks: [{ ...part, subtasks: [{ ...part }] }] }));
    expect(parsed.spec).toBeNull();
    expect(parsed.problem).toMatch(/depth|nest|split/i);
  });

  it('rejects a split that mixes Dynamic with an ordinary workflow', () => {
    const parsed = extractSpec(fence({ ...part, subtasks: [{ ...part }, { ...part, workflow: 'small' }] }));
    expect(parsed.spec).toBeNull();
    expect(parsed.problem).toMatch(/dynamic.*workflow|workflow.*dynamic/i);
  });

  it('rejects a Dynamic check plan that no longer matches its acceptance outcomes', () => {
    const parsed = extractSpec(fence({ ...part, acceptanceChecks: [[], [{ kind: 'review' }]], subtasks: [] }));
    expect(parsed.spec).toBeNull();
    expect(parsed.problem).toMatch(/check/i);
  });
});

async function setupBinding() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: 'Read-only fixture.' }) });
  const rt = makeRuntime(dir, {}, { backend });
  active.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Dynamic Hub fixture' }, 'test');
  const owner = rt.agents.create({ name: 'Roadmap owner', role: 'Project lead', provider: 'claude-code' }, 'test');
  const executor = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'codex' }, 'test');
  // The Dynamic definition is installed by the runtime implementation under integration.
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: part.title, acceptance: part.acceptance, template: 'small', preferredLeadAgentId: executor.id }, 'test');
  rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(item.id);
  return { rt, backend, project, owner, executor, item: rt.workItems.get(item.id) };
}

describe('Dynamic board ownership and reserve', () => {
  it('binds a board-started Dynamic task once to the Roadmap owner regardless of executor', async () => {
    const { rt, project, owner, executor, item } = await setupBinding();
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'Keep agreed scope', expectedRevision: 0 }, 'person');
    const task = rt.chat.ensureDynamicBinding(item.id, 'test');
    expect(task?.speakerAgentId).toBe(owner.id);
    expect(task?.speakerAgentId).not.toBe(executor.id);
    expect(task?.settings.projectLead).toMatchObject({ agentId: owner.id, revision: 1 });
    expect(rt.chat.ensureDynamicBinding(item.id, 'test')?.id).toBe(task?.id);
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_tasks').get()).toEqual({ n: 1 });
  });

  it('keeps a Dynamic task under an ordinary epic independent of its Small sibling', async () => {
    const { rt, project } = await setupBinding();
    const root = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Existing ordinary epic', acceptance: part.acceptance }, 'test');
    const small = rt.workItems.create({ projectId: project.id, parentId: root.id, type: 'task', title: 'Small sibling', acceptance: part.acceptance, template: 'small' }, 'test');
    const dynamic = rt.workItems.create({ projectId: project.id, parentId: root.id, type: 'task', title: 'Dynamic sibling', acceptance: part.acceptance, template: 'dynamic' }, 'test');
    const task = rt.chat.ensureDynamicBinding(dynamic.id, 'test');
    expect(task?.settings.dynamicRootItemId).toBe(dynamic.id);
    expect(rt.workItems.get(dynamic.id).dynamicContract).toMatchObject({ rootItemId: dynamic.id, plannedItemIds: [dynamic.id], reserveLimit: 0 });
    expect(rt.workItems.get(small.id).dynamicContract).toBeNull();
    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('refuses an empty Dynamic epic or ordinary sibling before freezing the shared root', async () => {
    const { rt, project } = await setupBinding();
    const root = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Unplanned Dynamic epic', acceptance: part.acceptance }, 'test');
    rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);
    expect(() => rt.chat.ensureDynamicBinding(root.id, 'test')).toThrow();
    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
    const child = rt.workItems.create({ projectId: project.id, parentId: root.id, type: 'task', title: 'Ordinary sibling', acceptance: part.acceptance, template: 'small' }, 'test');
    expect(() => rt.chat.ensureDynamicBinding(root.id, 'test')).toThrow();
    expect(rt.workItems.get(child.id).dynamicContract).toBeNull();
    expect(rt.workItems.get(root.id).dynamicContract).toBeNull();
  });

  it('uses Cortex for a never-assigned owner but never silently replaces a revoked owner', async () => {
    const { rt, project, owner, item } = await setupBinding();
    const first = rt.chat.ensureDynamicBinding(item.id, 'test');
    expect(first?.speakerAgentId).toBeNull();
    rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
    rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'person');
    const revoked = rt.chat.ensureDynamicBinding(item.id, 'test');
    expect(revoked?.status).toBe('awaiting_unblock');
    expect(revoked?.question).toMatchObject({ serious: true, choices: [] });
  });
});

async function setupEpic(script?: import('../src/execution/backend.ts').ScriptFn, acceptance = part.acceptance, acceptanceChecks?: WorkItem['acceptanceChecks']) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: script ?? (() => ({ answer: 'Business evidence.\n```orqestria-business-check\n' + JSON.stringify({ verdict: 'approved', summary: 'Saved state meets the agreed goal', criteria: [{ criterion: 0, proof: 'The child test and independent review prove persistence.' }] }) + '\n```' })) });
  const rt = makeRuntime(dir, {}, { backend }); active.push(rt);
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: ['unrelated_external'] });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Dynamic business fixture' }, 'test');
  const owner = rt.agents.create({ name: 'Roadmap owner', role: 'Project lead', provider: 'codex' }, 'test');
  rt.projectLead.update(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'Check only agreed outcomes', expectedRevision: 0 }, 'person');
  const root = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Persistent profiles', acceptance, ...(acceptanceChecks ? { acceptanceChecks } : {}) }, 'test');
  const child = rt.workItems.create({ projectId: project.id, type: 'task', title: part.title, acceptance, parentId: root.id, template: 'dynamic', runPolicy: { weight: 'light' } }, 'test');
  rt.db.prepare("UPDATE work_items SET template = 'dynamic' WHERE id = ?").run(root.id);
  const task = rt.chat.ensureDynamicBinding(child.id, 'test')!;
  return { rt, backend, project, owner, root: rt.workItems.get(root.id), child: rt.workItems.get(child.id), task };
}
function markCompleted(rt: Runtime, item: WorkItem, state = 'done') {
  const runId = randomUUID(), artifactId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, budget, execution_count, dynamic_contract, created_at, updated_at) VALUES (?, ?, ?, 'dynamic', '[\"dynamic\"]', 'completed', ?, 2, ?, ?, ?)").run(runId, item.projectId, item.id, JSON.stringify({ maxExecutions: item.dynamicContract?.maxExecutions ?? 40 }), JSON.stringify(item.dynamicContract), at, at);
  rt.db.prepare("INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, created_at) VALUES (?, ?, ?, 'dynamic', 'change', 'Verified persistence changes', 'fixture-hash', ?)").run(artifactId, item.projectId, runId, at);
  rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, artifact_id, selection, created_at, updated_at) VALUES (?, ?, 'dynamic', 1, 'complete', ?, '{\"dynamicFinalReview\":{\"status\":\"approved\"}}', ?, ?)").run(randomUUID(), runId, artifactId, at, at);
  rt.workItems.addEvidence(item.id, item.acceptance.flatMap((_, criterion) => [{ kind: 'test' as const, criterion, ref: artifactId, runId, by: 'synthetic-test' }, { kind: 'review' as const, criterion, ref: artifactId, runId, by: 'independent-fixture-reviewer' }]), 'test');
  rt.db.prepare('UPDATE work_items SET state = ? WHERE id = ?').run(state, item.id);
  return runId;
}

/** A retained task snapshot: independently admitted run calls exhausted the coordinator ledger. */
async function exhaustedCoordinator(script?: import('../src/execution/backend.ts').ScriptFn) {
  const fixture = await setupEpic(script, ['The document index hides restricted documents']);
  const { rt, child, task, project, owner } = fixture;
  rt.db.prepare("UPDATE chat_tasks SET settings = json_set(settings, '$.leadBudget', json(?)) WHERE id = ?")
    .run(JSON.stringify(newLeadBudget(4)), task.id);
  const runId = markCompleted(rt, child);
  rt.db.prepare("UPDATE runs SET state = 'blocked', phases = '[\"dynamic\",\"preview\"]', steps = ? WHERE id = ?")
    .run(JSON.stringify({ preview: { type: 'preview', checksWithoutApp: true } }), runId);
  for (let i = 0; i < 4; i++) expect(rt.orchestrator.reserveRecoveryExecution(child.id, `before-renewal-${i}`)).toBe(true);
  const legacyAttempt = randomUUID(), legacyAt = new Date().toISOString();
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,selection,outcome,created_at,updated_at) VALUES (?,?,'preview',1,'complete','{}','no Roadmap check that runs without the app',?,?)")
    .run(legacyAttempt, runId, legacyAt, legacyAt);
  rt.events.append({ projectId: project.id, type: 'phase_attempt.updated', actor: 'orchestrator', payload: { workItemId: child.id, attemptId: legacyAttempt, phase: 'preview', from: 'queued', to: 'complete' } });
  restartLeadExecutions(rt.db, rt.events, task.id, 4, 'fixture-existing-grant');
  const grant = rt.events.append({ projectId: project.id, type: 'project_lead.budget_granted', actor: owner.id,
    payload: { taskId: task.id, workItemId: child.id, runId, maxExecutions: 40 } });
  for (let i = 0; i < 4; i++) expect(rt.orchestrator.reserveRecoveryExecution(child.id, `after-renewal-${i}`)).toBe(true);
  rt.db.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(runId);
  expect(taskBudget(rt.db, task.id)).toMatchObject({ originalLimit: 4, granted: 4, spent: 8 });
  expect(rt.orchestrator.getRun(runId).executionCount).toBeLessThan(rt.orchestrator.getRun(runId).budget.maxExecutions);
  return { ...fixture, runId, grant };
}

async function recordFirstHostVerification(fixture: Awaited<ReturnType<typeof exhaustedCoordinator>>) {
  const { rt, project, child, runId } = fixture;
  await new Promise(resolve => setTimeout(resolve, 5));
  const attemptId = randomUUID(), createdAt = new Date().toISOString();
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Document access checks', committed: true }, 'test');
  const criteria = ['public document', 'restricted document', 'revoked access', 'stable result'].map(text => rt.roadmap.addCriterion(project.id, part.id, text, 'test'));
  const checks = rt.roadmapEvidence.saveChecks(project.id, criteria.map(criterion => ({ criterionId: criterion.id, kind: 'command' as const, argv: ['node', 'check-document-access.mjs'] })), 'fixture-author', child.id,
    { runId, criterionVersions: Object.fromEntries(criteria.map(criterion => [criterion.id, criterion.version])) });
  const artifactId = randomUUID(), artifactAt = new Date().toISOString(), content = 'All four host document checks passed.';
  rt.db.prepare("INSERT INTO artifacts(id,project_id,run_id,phase,kind,content,content_hash,created_at) VALUES (?,?,?,'preview','test_report',?,?,?)")
    .run(artifactId, project.id, runId, content, createHash('sha256').update(content).digest('hex'), artifactAt);
  for (const check of checks) rt.roadmapEvidence.record(project.id, { criterionId: check.criterionId, checkId: check.id, kind: 'command', result: 'passed', stage: 'branch', by: 'orchestrator',
    evidence: { workItemId: child.id, commit: null, log: ['host check passed'], pictures: [], failedStep: null, reason: null } });
  const selection = { roadmapChecksInFlight: [], roadmapCheckResults: checks.map(check => ({ checkId: check.id, artifactId, result: 'passed' })) };
  const finishedAt = new Date().toISOString();
  const next = (rt.db.prepare("SELECT COALESCE(MAX(attempt),0)+1 AS n FROM phase_attempts WHERE run_id=? AND phase='preview'").get(runId) as { n: number }).n;
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,artifact_id,selection,created_at,updated_at) VALUES (?,?,'preview',?,'complete',?,?,?,?)")
    .run(attemptId, runId, next, artifactId, JSON.stringify(selection), createdAt, finishedAt);
  const summary = { skipped: false, shots: 0, failed: 0, error: null };
  rt.events.append({ projectId: project.id, type: 'preview.finished', actor: 'orchestrator', payload: { workItemId: child.id, runId, attemptId, artifactId, moment: 'end', screensRequired: false, ...summary } });
  rt.events.append({ projectId: project.id, type: 'phase_attempt.updated', actor: 'orchestrator', payload: { workItemId: child.id, attemptId, phase: 'preview', from: 'executing', to: 'complete' } });
  expect(previewCompletionSatisfied({ runId, artifactId, screensRequired: false, attachments: 0, summary, expectedCheckIds: checks.map(check => check.id),
    checks: checks.map(check => ({ checkId: check.id, kind: check.definition.kind, sourceRunId: runId, artifactId, result: 'passed' })) })).toBe(true);
  return { attemptId, artifactId };
}

describe('progress funds exhausted task coordination', () => {
  const exhaustedAssessment = async (script?: import('../src/execution/backend.ts').ScriptFn) => {
    const fixture = await exhaustedCoordinator(script);
    await recordFirstHostVerification(fixture);
    await new Promise(resolve => setTimeout(resolve, 5));
    fixture.rt.events.append({ projectId: fixture.project.id, type: 'project_lead.budget_granted', actor: 'fixture',
      payload: { taskId: fixture.task.id, workItemId: fixture.root.id, maxExecutions: 8, fulfilledPreviewItems: [fixture.child.id] } });
    await fixture.rt.chat.checkDynamicBusiness(fixture.root.id, 'test'); await fixture.rt.chat.idle();
    return fixture;
  };

  it('shows a technical assessment budget hold without business approval choices', async () => {
    const { rt, task, root } = await exhaustedAssessment();
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ kind: 'unblock', workItemId: null, choices: [], machineReason: { kind: 'budget_used' }, held: { current: { stage: 'business', workItemId: root.id } } });
    expect(rt.chat.tasks.get(task.id).question).not.toHaveProperty('businessCheck');
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'running' });
  });

  it('refuses numeric business approval on a technical budget card, including an old mixed shape', async () => {
    const { rt, task, root } = await exhaustedAssessment();
    const before = rt.workItems.get(root.id).evidence;
    const held = rt.chat.tasks.get(task.id);
    if (held.question?.kind !== 'unblock') throw new Error('Missing fixture hold');
    rt.chat.tasks.update(task.id, { question: { ...held.question, businessCheck: true, workItemId: root.id,
      choices: [{ label: 'Approve', instruction: 'Approve' }] } }, 'test');
    expect(() => rt.chat.unblock(task.id, 0, 'person')).toThrow();
    expect(rt.workItems.get(root.id).evidence).toEqual(before);
    expect(rt.workItems.get(root.id).dynamicState.business).not.toMatchObject({ status: 'approved' });
  });

  it('more_runs funds and starts the held assessment without creating acceptance evidence', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fixture = await exhaustedAssessment(async () => {
      await gate;
      return { answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'approved', summary: 'The evidence proves the outcome.', criteria: [{ criterion: 0, proof: 'The completed independent checks prove access isolation.' }] }) + '\n```' };
    });
    const { rt, task, root, backend } = fixture;
    const before = rt.workItems.get(root.id).evidence, budget = taskBudget(rt.db, task.id)!;
    try {
      expect(() => rt.chat.unblock(task.id, 'more_runs', 'person')).not.toThrow();
      await expect.poll(() => backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK')).length).toBe(1);
      expect(rt.workItems.get(root.id).evidence).toEqual(before);
      expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'running' });
      expect(rt.events.matching(root.projectId, 'dynamic.business_checked', 'workItemId', root.id)).toHaveLength(0);
      const paid = taskBudget(rt.db, task.id)!;
      expect(paid.spent).toBe(budget.spent + 1);
      expect(paid.granted).toBe(budget.granted + budget.originalLimit);
      expect(rt.workItems.get(root.id).dynamicContract!.maxExecutions).toBeGreaterThanOrEqual(paid.originalLimit + paid.granted);
    } finally { release(); await rt.chat.idle(); }
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'approved' });
    expect(rt.workItems.get(root.id).evidence.some(evidence => evidence.kind === 'person')).toBe(false);
  });

  const holdBusiness = (fixture: Awaited<ReturnType<typeof exhaustedCoordinator>>, typed = false) => {
    const { rt, task, root } = fixture;
    const chat = rt.chat as unknown as { businessNeedsPerson(task: ChatTask, rootId: string, summary: string, actor: string): void; holdLeadBudget(taskId: string, actor: string): void };
    if (typed) {
      rt.workItems.updateDynamicState(root.id, { business: { ...rt.workItems.get(root.id).dynamicState.business as object, status: 'running' } }, 'test');
      rt.chat.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: { workItemId: root.id, stage: 'business', ask: [], next: 0, reason: 'Assess the completed work.' } } }, 'test');
      chat.holdLeadBudget(task.id, 'orchestrator');
    } else chat.businessNeedsPerson(rt.chat.tasks.get(task.id), root.id, 'A retained host wait; its prose is not a routing signal.', 'orchestrator');
  };
  const heartbeat = async (rt: Runtime, times = 1) => {
    rt.chat.recover(); await rt.chat.idle();
    for (let i = 0; i < times; i++) { await rt.chat.supervise(); await rt.chat.idle(); }
  };

  it('revalidates a retained never-started legacy business hold through the heartbeat and dispatches once', async () => {
    const fixture = await exhaustedCoordinator();
    const { rt, task, root, backend, project } = fixture;
    await recordFirstHostVerification(fixture);
    holdBusiness(fixture);
    const old = rt.chat.tasks.get(task.id);
    expect(old.question).toMatchObject({ businessCheck: true });
    expect(old.question?.kind === 'unblock' && old.question.machineReason).toBeUndefined();
    await heartbeat(rt, 3);
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'approved' });
    expect(taskBudget(rt.db, task.id)?.spent).toBe(9);
    expect(rt.events.matching(project.id, 'project_lead.budget_granted', 'taskId', task.id)).toHaveLength(2);
  });

  it('revalidates a typed business budget hold after a previously settled assessment', async () => {
    let assessmentContext: unknown;
    const fixture = await exhaustedCoordinator(() => {
      assessmentContext = fixture.rt.workItems.get(fixture.root.id).dynamicState.business;
      return { answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'person', summary: 'The lead should assess this technical result.', criteria: [] }) + '\n```' };
    });
    const { rt, task, root, backend, project } = fixture;
    await recordFirstHostVerification(fixture);
    const messageId = randomUUID(), dispatchId = 'before-renewal-0';
    const context = { handedBack: 'Already returned to the lead once.', messageId, summary: 'The previous assessment found one bounded gap.', followupId: fixture.child.id };
    rt.workItems.updateDynamicState(root.id, { businessExecutionCount: 1, business: { status: 'pending', ...context } }, 'test');
    rt.events.append({ projectId: project.id, type: 'chat.task_step_dispatched', actor: 'orchestrator', payload: { taskId: task.id, messageId, step: 'unblock_business', dispatchId, backend: 'scripted' } });
    rt.events.append({ projectId: project.id, type: 'chat.task_step_finished', actor: 'orchestrator', payload: { taskId: task.id, messageId, dispatchId, exitCode: 0 } });
    holdBusiness(fixture, true);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'running', ...context });
    await heartbeat(rt, 3);
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    expect(backend.calls.find(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))?.prompt).toContain('YOUR PREVIOUS HANDOVER TO THE PERSON');
    expect(assessmentContext).toMatchObject({ status: 'running', ...context });
    expect(rt.workItems.get(root.id).dynamicState.businessExecutionCount).toBe(2);
  });

  it.each(['missing_counter', 'prior_post', 'prior_dispatch', 'owner_decision', 'other_hold', 'paused', 'no_progress', 'hard_budget'] as const)
    ('does not reopen or repeatedly write a legacy business hold with %s', async boundary => {
      const fixture = await exhaustedCoordinator();
      const { rt, task, root, backend, project } = fixture;
      if (boundary !== 'no_progress') await recordFirstHostVerification(fixture);
      holdBusiness(fixture);
      if (boundary === 'missing_counter') rt.db.prepare("UPDATE work_items SET dynamic_state = json_remove(dynamic_state, '$.businessExecutionCount') WHERE id = ?").run(root.id);
      if (boundary === 'prior_post' || boundary === 'prior_dispatch') rt.events.append({ projectId: project.id,
        type: boundary === 'prior_post' ? 'chat.message_posted' : 'chat.task_step_dispatched', actor: 'orchestrator',
        payload: { taskId: task.id, messageId: randomUUID(), step: 'unblock_business', dispatchId: randomUUID() } });
      if (boundary === 'owner_decision' || boundary === 'other_hold') {
        const held = rt.chat.tasks.get(task.id);
        if (held.question?.kind !== 'unblock') throw new Error('Missing fixture hold');
        rt.chat.tasks.update(task.id, { question: { ...held.question, ...(boundary === 'owner_decision' ? { ownerField: 'live_data' as const, stopReason: 'owner_decision' as const } : { machineReason: { kind: 'planning_unknown' as const } }) } }, 'test');
      }
      if (boundary === 'paused') rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
      if (boundary === 'hard_budget') {
        const run = rt.projectRun.start(project.id, { budget: 8, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
        rt.db.prepare("UPDATE projects SET settings=json_set(settings,'$.projectRun.spent',8) WHERE id=?").run(project.id);
        rt.db.prepare("UPDATE chat_tasks SET settings=json_set(settings,'$.projectRunId',?) WHERE id=?").run(run.id, task.id);
      }
      const before = rt.chat.tasks.get(task.id), budget = taskBudget(rt.db, task.id);
      await heartbeat(rt);
      const eventCount = rt.events.lastId();
      await heartbeat(rt, 3);
      expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(0);
      expect(rt.chat.tasks.get(task.id).question).toEqual(before.question);
      expect(taskBudget(rt.db, task.id)).toEqual(budget);
      expect(rt.events.lastId()).toBe(eventCount);
    });

  it('does not let a legacy artifactless preview consume the first verified host milestone', async () => {
    const fixture = await exhaustedCoordinator();
    await recordFirstHostVerification(fixture);
    const chat = fixture.rt.chat as unknown as { taskMovedSince(task: typeof fixture.task, since: string): boolean };
    expect(chat.taskMovedSince(fixture.rt.chat.tasks.get(fixture.task.id), fixture.grant.createdAt)).toBe(true);
  });

  it('funds the existing completion coordinator from first verified progress after independently admitted run calls', async () => {
    const fixture = await exhaustedCoordinator();
    const { rt, root, task, backend } = fixture;
    await recordFirstHostVerification(fixture);
    await rt.chat.checkDynamicBusiness(root.id, 'test');
    await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'approved' });
    const after = taskBudget(rt.db, task.id)!;
    expect(after.spent).toBe(9);
    expect(after.granted).toBeGreaterThan(4);
    expect(rt.workItems.get(root.id).dynamicContract!.maxExecutions).toBeGreaterThanOrEqual(after.originalLimit + after.granted);
  });

  it('does not fund another coordination round after an already-consumed host proof is invalidated and proved again', async () => {
    const fixture = await exhaustedCoordinator();
    const { rt, task, root, backend, project, runId } = fixture;
    await recordFirstHostVerification(fixture);
    const proofAt = rt.events.matching(project.id, 'phase_attempt.updated', 'workItemId', fixture.child.id).at(-1)!.createdAt;
    await new Promise(resolve => setTimeout(resolve, 5));
    const consumed = rt.events.append({ projectId: project.id, type: 'project_lead.budget_granted', actor: 'fixture-existing-grant', payload: { taskId: task.id, workItemId: root.id, runId, maxExecutions: 40 } });
    // Legacy grants have no obligation token. Equal wall-clock timestamps must not erase an
    // already completed host receipt and make the repaired obligation first again.
    rt.db.prepare("UPDATE roadmap_verifications SET invalidated_at = ? WHERE project_id = ?").run(proofAt, project.id);
    rt.db.prepare("UPDATE roadmap_checks SET superseded_at = ? WHERE work_item_id = ?").run(proofAt, fixture.child.id);
    await recordFirstHostVerification(fixture);
    const before = taskBudget(rt.db, task.id)!;
    const chat = rt.chat as unknown as { taskMovedSince(task: ChatTask, since: string): boolean };
    expect(chat.taskMovedSince(rt.chat.tasks.get(task.id), consumed.createdAt)).toBe(false);
    for (let i = 0; i < 3; i++) { await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle(); }
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(0);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
  });

  it('retains the consumed obligation after a real automatic grant, invalidation and a new passing attempt', async () => {
    const fixture = await exhaustedCoordinator();
    const { rt, root, child, task, backend, runId, project } = fixture;
    await recordFirstHostVerification(fixture);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    const firstGrant = rt.events.matching(project.id, 'project_lead.budget_granted', 'taskId', task.id).at(-1)!;
    expect(firstGrant.id).toBeGreaterThan(fixture.grant.id);
    expect(firstGrant.payload.fulfilledPreviewItems).toEqual([child.id]);
    const budget = taskBudget(rt.db, task.id)!;
    rt.db.prepare("UPDATE runs SET state = 'blocked' WHERE id = ?").run(runId);
    for (let i = budget.spent; i < budget.originalLimit + budget.granted; i++) {
      expect(rt.orchestrator.reserveRecoveryExecution(child.id, `after-proof-grant-${i}`)).toBe(true);
    }
    rt.db.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(runId);
    await new Promise(resolve => setTimeout(resolve, 5));
    const invalidatedAt = new Date().toISOString();
    rt.db.prepare('UPDATE roadmap_verifications SET invalidated_at = ? WHERE project_id = ?').run(invalidatedAt, project.id);
    rt.db.prepare('UPDATE roadmap_checks SET superseded_at = ? WHERE work_item_id = ?').run(invalidatedAt, child.id);
    await recordFirstHostVerification(fixture);
    rt.workItems.updateDynamicState(root.id, { business: { status: 'pending' } }, 'test');
    rt.chat.tasks.update(task.id, { status: 'running', question: null }, 'test');
    const before = taskBudget(rt.db, task.id);
    for (let i = 0; i < 3; i++) { await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle(); }
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
    expect(rt.events.matching(project.id, 'project_lead.budget_granted', 'taskId', task.id).at(-1)!.id).toBe(firstGrant.id);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'running' });
  });

  it('keeps an artifactless terminal marker from funding coordination without a host proof', async () => {
    const { rt, root, task, backend } = await exhaustedCoordinator();
    const before = taskBudget(rt.db, task.id);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(0);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'running' });
  });

  it.each(['budget', 'deadline', 'stopped'] as const)('does not renew or dispatch beyond the absolute ProjectRun %s boundary', async boundary => {
    const fixture = await exhaustedCoordinator();
    const { rt, project, task, root, backend } = fixture;
    await recordFirstHostVerification(fixture);
    const projectRun = rt.projectRun.start(project.id, { budget: 20, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
    rt.db.prepare("UPDATE chat_tasks SET settings = json_set(settings, '$.projectRunId', ?) WHERE id = ?").run(projectRun.id, task.id);
    if (boundary === 'budget') rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun.spent', 20) WHERE id = ?").run(project.id);
    if (boundary === 'deadline') rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun.deadline', '2000-01-01T00:00:00Z') WHERE id = ?").run(project.id);
    if (boundary === 'stopped') rt.projectRun.stop(project.id, 'person', 'person');
    const before = taskBudget(rt.db, task.id);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(0);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
  });

  it.each(['paused', 'cancelled', 'owner_revoked'] as const)('does not turn new proof into permission after %s', async stop => {
    const fixture = await exhaustedCoordinator();
    const { rt, project, task, root, backend } = fixture;
    await recordFirstHostVerification(fixture);
    if (stop === 'owner_revoked') rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', expectedRevision: 1, instructions: '' }, 'person');
    else if (stop === 'paused') rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
    else rt.chat.tasks.update(task.id, { status: stop }, 'person');
    const before = taskBudget(rt.db, task.id);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(0);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
    if (stop === 'paused') {
      expect(rt.chat.tasks.get(task.id).status).toBe('running');
      expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'pending' });
      rt.projects.setPause(project.id, null, 'person');
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    }
  });

  it('rechecks a pause after asynchronous preparation and resumes the preserved coordinator only after the person resumes', async () => {
    const fixture = await exhaustedCoordinator();
    const { rt, project, task, root, backend } = fixture;
    await recordFirstHostVerification(fixture);
    const before = taskBudget(rt.db, task.id);
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    vi.spyOn(rt.monitor, 'acquire').mockImplementationOnce(async (...args) => {
      const release = await acquire(...args);
      rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
      return release;
    });
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls).toHaveLength(0);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'unblocking', question: null, unblock: { current: { stage: 'business' } } });
    rt.projects.setPause(project.id, null, 'person');
    const chat = rt.chat as unknown as { advanceUnblock(taskId: string, actor: string): Promise<void> };
    await chat.advanceUnblock(task.id, 'test'); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
  });

  it('keeps a direct human conversation available while autonomous project work is paused', async () => {
    const { rt, project, owner, backend, task } = await setupEpic(() => ({ answer: 'The document index is waiting for you to resume project work.' }));
    rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
    const before = taskBudget(rt.db, task.id);
    await rt.chat.send(project.id, { agentId: owner.id, message: 'Explain the document index status.' }, 'person'); await rt.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(taskBudget(rt.db, task.id)).toEqual(before);
  });
});

describe('Dynamic bounded reserve and business check', () => {
  it('keeps the epic business gate separate from its child final-review seats',async()=>{
    const {rt,root,child,owner}=await setupEpic();
    const reviewer=rt.agents.create({name:'Verifier',role:'Reviewer',provider:'codex'},'test');
    rt.workItems.update(root.id,{allocation:{mode:'manual',leadAgentId:owner.id,reviewerAgentIds:[reviewer.id]}},'test');
    markCompleted(rt,child);
    await rt.chat.checkDynamicBusiness(root.id,'test');await rt.chat.idle();
    expect(rt.workItems.get(root.id).state).toBe('done');
  });
  it('closes an epic whose criterion names two experts with the reviews they gave in its part', async () => {
    const checks = [[{ kind: 'review' as const, role: 'Security' }, { kind: 'review' as const, role: 'Legal' }]];
    const { rt, root, child } = await setupEpic(undefined, ['Card data never leaves the payment page'], checks);
    const runId = markCompleted(rt, child);
    rt.workItems.addEvidence(child.id, [{ kind: 'review', criterion: 0, ref: 'sec', runId, by: 'Ivy', roles: ['Security'] }, { kind: 'review', criterion: 0, ref: 'law', runId, by: 'Max', roles: ['Legal'] }], 'test');
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(rt.workItems.get(root.id).evidence.filter((e) => e.roles).map((e) => e.by).sort()).toEqual(['Ivy', 'Max']);
  });
  it('starts a business check that never ran when its hold is seen again, instead of waiting for a person', async () => {
    const { rt, root, child, task, backend } = await setupEpic();
    markCompleted(rt, child);
    rt.workItems.updateDynamicState(root.id, { business: { status: 'pending' } }, 'test');
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: 'held', workItemId: child.id, title: root.title, speaker: 'Lead', choices: [], serious: true, why: 'held', machineReason: { kind: 'dynamic_business' } } as never }, 'test');
    rt.chat.recover(); await rt.chat.idle(); await rt.chat.supervise(); await rt.chat.idle();
    expect(backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'))).toHaveLength(1);
    expect(rt.workItems.get(root.id).state).toBe('done');
  });
  it('checks an epic whose part ended with open points, and shows the check what stayed unproven', async () => {
    const { rt, root, child, task, backend } = await setupEpic();
    const runId = markCompleted(rt, child);
    rt.db.prepare("UPDATE work_items SET evidence = '[]' WHERE id = ?").run(child.id);
    const service = rt.chat.dynamicTasks;
    expect(service.childrenDone(root.id)).toBe(false);
    rt.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ schemaVersion: 1,
      openPoints: [{ phase: 'testing', gate: 'proof', lines: ['the ledger export was never opened'], at: new Date().toISOString() }] }), runId);
    expect(service.childrenDone(root.id)).toBe(true);
    rt.workItems.updateDynamicState(root.id, { business: { status: 'pending' } }, 'test');
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: 'held', workItemId: child.id, title: root.title, speaker: 'Lead', choices: [], serious: true, why: 'held', machineReason: { kind: 'dynamic_business' } } as never }, 'test');
    rt.chat.recover(); await rt.chat.idle(); await rt.chat.supervise(); await rt.chat.idle();
    const checks = backend.calls.filter(call => call.prompt.includes('DYNAMIC BUSINESS CHECK'));
    expect(checks).toHaveLength(1);
    expect(checks[0]!.prompt).toContain('the ledger export was never opened');
    expect(rt.workItems.get(root.id).state).toBe('done');
  });
  it('admits each sibling recovery within its own run budget even when the epic aggregate is full', async () => {
    const { rt, root, child } = await setupEpic();
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    const proposal = rt.chat.applyDynamicProposal(child.id, { title: 'Reload check', description: 'Verify the agreed persistence outcome', servesCriterion: 0 }, 'test');
    if (proposal.kind !== 'reserve') throw new Error('Missing reserved sibling');
    const sibling = rt.workItems.get(proposal.workItemId);
    const runs = [markCompleted(rt, child), markCompleted(rt, sibling)];
    for (const id of runs) rt.db.prepare("UPDATE runs SET state = 'blocked', execution_count = 0 WHERE id = ?").run(id);
    rt.workItems.updateDynamicState(root.id, { businessExecutionCount: root.dynamicContract!.maxExecutions - 1 }, 'test');
    const admitted = await Promise.all([child, sibling].map(item => Promise.resolve().then(() => rt.orchestrator.reserveRecoveryExecution(item.id))));
    expect(admitted.filter(Boolean)).toHaveLength(2);
    expect(runs.reduce((sum, id) => sum + rt.orchestrator.getRun(id).executionCount, 0)).toBe(2);
  });

  it('remembers the lead that proposed a reserve item as the author of its brief', async () => {
    const { rt, child, owner } = await setupEpic();
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    const added = rt.chat.applyDynamicProposal(child.id, { title: 'Cover reload', description: 'Prove the stored profile survives reloading', servesCriterion: 0 }, 'test', owner.id);
    if (added.kind !== 'reserve') throw new Error('Missing reserved sibling');
    expect(rt.workItems.get(added.workItemId).briefAuthor).toBe(owner.id);
  });

  it('deducts reserve once, ignores renamed replay, and proposes excess or unscoped work on Roadmap', async () => {
    const { rt, root, child, task } = await setupEpic();
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    const proposal = { title: 'Cover reload', description: 'Prove the agreed stored profile survives reloading', servesCriterion: 0 };
    const added = rt.chat.applyDynamicProposal(child.id, proposal, 'test');
    expect(added.kind).toBe('reserve');
    const replay = rt.chat.applyDynamicProposal(child.id, { ...proposal, title: 'Reload persistence' }, 'test');
    expect(replay).toMatchObject({ ...added, duplicate: true });
    expect(rt.workItems.get(root.id).dynamicState.reserveItemIds).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).workItemIds).toHaveLength(3);
    const outside = rt.chat.applyDynamicProposal(child.id, { title: 'Another feature', description: 'Unplanned scope', servesCriterion: 99 }, 'test');
    expect(outside.kind).toBe('roadmap');
    expect(rt.roadmap.proposals(root.projectId)).toHaveLength(1);
    expect(rt.workItems.children(root.id)).toHaveLength(2);
  });

  it('runs one read-only owner check, charges the original aggregate budget, and preserves parent evidence', async () => {
    const { rt, root, child, backend, owner } = await setupEpic();
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test');
    await rt.chat.idle();
    await rt.chat.checkDynamicBusiness(root.id, 'test');
    await rt.chat.idle();
    const checks = backend.calls.filter((call) => call.prompt.includes('DYNAMIC BUSINESS CHECK'));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ mode: 'read_only', agent: { id: owner.id } });
    // The check runs before the merge: the work is on its branch, and not being on the default branch yet is no gap.
    expect(checks[0]!.prompt).toContain('Orqestria merges the work into the default branch only after this check approves it');
    const saved = rt.workItems.get(root.id);
    expect(saved.dynamicState.business).toMatchObject({ status: 'approved' });
    expect(saved.dynamicState.businessExecutionCount).toBe(1);
    expect(saved.state).toBe('done');
    expect(saved.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', criterion: 0, by: owner.name })]));
  });

  it('finishes one business followup using its latest run proof without another owner call', async () => {
    const { rt, root, child, backend } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'missing', summary: 'The reload proof is missing', criteria: [], followup: { title: 'Finish the agreed reload proof', description: 'Verify stored profile reload', servesCriterion: 0 } }) + '\n```' }));
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const saved = rt.workItems.get(root.id);
    expect(saved.dynamicState.business).toMatchObject({ status: 'followup' });
    const followup = rt.workItems.get((saved.dynamicState.reserveItemIds as string[])[0]!);
    markCompleted(rt, followup);
    const latestRun = markCompleted(rt, followup);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const latestReview = rt.workItems.get(followup.id).evidence.find((entry) => entry.kind === 'review' && entry.runId === latestRun)!;
    expect(rt.workItems.get(root.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', ref: latestReview.ref, criterion: 0, runId: null })]));
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(backend.calls).toHaveLength(1);
  });

  it('names what is missing when the one followup ended without proving it', async () => {
    const { rt, root, child, task } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'missing', summary: 'No printed invoice was compared with its stored total', criteria: [], followup: { title: 'Compare a printed invoice', description: 'Print one invoice and compare its total', servesCriterion: 0 } }) + '\n```' }));
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const followup = rt.workItems.get((rt.workItems.get(root.id).dynamicState.reserveItemIds as string[])[0]!);
    const runId = markCompleted(rt, followup);
    rt.db.prepare("UPDATE work_items SET evidence = '[]' WHERE id = ?").run(followup.id);
    rt.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ schemaVersion: 1,
      openPoints: [{ phase: 'dynamic', gate: 'review', lines: ['no printer was reachable'], at: new Date().toISOString() }] }), runId);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true, why: expect.stringContaining('No printed invoice was compared with its stored total') } });
  });

  it('does not start a business check for a cancelled child', async () => {
    const { rt, root, child, backend } = await setupEpic();
    markCompleted(rt, child, 'cancelled');
    await rt.chat.checkDynamicBusiness(root.id, 'test');
    await rt.chat.idle();
    expect(backend.calls).toHaveLength(0);
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'pending' });
  });
});

describe('Dynamic output scope', () => {
  it('keeps unauthorized direction assumptions visible to the Dynamic owner guard without changing ordinary Hub parsing', () => {
    const answer = '```orqestria-decisions\n' + JSON.stringify([{ questionId: 'storage-cost', class: 'direction', choice: 'Pay for extra storage', why: 'Assumed need', basis: 'assumed', reversible: true }]) + '\n```';
    expect(extractDecisions(answer).decisions).toEqual([]);
    expect(extractDecisions(answer, { keepUnapprovedDirection: true }).decisions).toHaveLength(1);
  });

  it('preserves the original criterion index in the existing proposal block', () => {
    const answer = '```orqestria-work-items\n' + JSON.stringify([{ title: 'Finish reload proof', type: 'task', servesCriterion: 0 }]) + '\n```';
    expect(extractProposals(answer).proposals[0]).toMatchObject({ servesCriterion: 0 });
  });
});

describe('Dynamic business boundary failures', () => {
  it('cannot approve with missing original criterion proof or run another check after the failed assessment', async () => {
    const { rt, root, child, backend } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'approved', summary: 'Looks complete', criteria: [] }) + '\n```' }));
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls).toHaveLength(1);
    expect(rt.workItems.get(root.id).state).not.toBe('done');
    expect(rt.workItems.get(root.id).evidence).toHaveLength(0);
    expect(rt.chat.tasks.forWorkItem(root.id)?.question).toMatchObject({ businessCheck: true });
  });

  describe('an Autonomous project lead hands the business check to the person', () => {
    const check = (verdict: string, summary: string, criteria: unknown[] = []) => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict, summary, criteria }) + '\n```' });
    const proven = [{ criterion: 0, proof: 'The child test and independent review prove persistence.' }];

    it('is asked again when nothing in its reason is the owner\'s call, and then decides', async () => {
      // ugyfelkapu-letolto: "the work is still on child branches and the handoff names open UX questions" went to the person.
      let calls = 0;
      const { rt, root, child, task, backend } = await setupEpic((request) => (++calls === 1
        ? check('person', 'The work is still on child branches and the handoff names four open UX questions.')
        : (expect(request.prompt).toContain('four open UX questions'), check('approved', 'Saved state meets the agreed goal', proven))));
      markCompleted(rt, child);
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      expect(backend.calls).toHaveLength(2);
      expect(rt.chat.tasks.get(task.id).question?.kind).not.toBe('unblock');
      expect(rt.workItems.get(root.id).state).toBe('done');
    });

    it('reaches the person at once when the reason is the owner\'s call', async () => {
      const { rt, root, child, task, backend } = await setupEpic(() => check('person', 'Finishing this needs us to increase the budget for the storage service.'));
      markCompleted(rt, child);
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      expect(backend.calls).toHaveLength(1);
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    });

    // Principle 6: what an agent can prove, it proves. ugyfelkapu-letolto, 2026-11-05: "every wide and narrow browser walkthrough
    // is open" waited on the person for three hours, though an agent with the browser can walk the screens and photograph them.
    it('gives a walkthrough an agent can make to an agent as the one followup, not to the person', async () => {
      const prompts: string[] = [];
      const { rt, root, child, task, backend } = await setupEpic((request) => {
        prompts.push(request.prompt);
        return prompts.length === 1
          ? check('person', 'The tests inspect rendered HTML, but every wide and narrow browser walkthrough is open.')
          : { answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'missing', summary: 'The browser walkthrough is missing', criteria: [],
            followup: { title: 'Walk through the screens in the browser', description: 'Open each screen wide and narrow and attach the screenshots', servesCriterion: 0 } }) + '\n```' };
      });
      vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
      markCompleted(rt, child);
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      for (const prompt of prompts) expect(prompt).toContain(AGENT_PROOF_RULE);
      expect(backend.calls).toHaveLength(2);
      expect(rt.chat.tasks.get(task.id).question?.kind).not.toBe('unblock');
      expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'followup' });
    });

    it('reaches the person at once when the check names the owner\'s field, whatever its words', async () => {
      const prompts: string[] = [];
      const { rt, root, child, task, backend } = await setupEpic((request) => {
        prompts.push(request.prompt);
        return { answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'person', summary: 'Choosing between the two delivered layouts is yours.', criteria: [], ownerField: 'direction' }) + '\n```' };
      });
      markCompleted(rt, child);
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      expect(prompts[0]).toContain('"ownerField"');
      expect(backend.calls).toHaveLength(1);
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    });

    it('is asked again only once', async () => {
      const { rt, root, child, task, backend } = await setupEpic(() => check('person', 'Please confirm the delivered flow.'));
      markCompleted(rt, child);
      await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
      expect(backend.calls).toHaveLength(2);
      expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    });
  });

  it('lets the person answer the planned business question in Auto without a second agent check', async () => {
    const { rt, root, child, task, backend } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'person', summary: 'Please confirm the delivered user flow meets the agreed goal', criteria: [] }) + '\n```' }));
    rt.chat.tasks.update(task.id, { autonomy: 'auto' }, 'person');
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    rt.chat.unblock(task.id, 0, 'person'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'person', criterion: 0, by: 'person' })]));
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(backend.calls).toHaveLength(1);
  });

  it('records an actual human business review when the planned root review is delegated to the person', async () => {
    const { rt, root, child, task, backend, owner } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'person', summary: 'Please independently verify the agreed user flow', criteria: [] }) + '\n```' }), part.acceptance, [[{ kind: 'review' }]]);
    rt.chat.tasks.update(task.id, { autonomy: 'auto' }, 'person');
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    rt.chat.unblock(task.id, 0, 'project-owner'); await rt.chat.idle();
    const saved = rt.workItems.get(root.id);
    expect(saved.state).toBe('done');
    expect(saved.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'person', criterion: 0, by: 'project-owner', runId: null }),
      expect.objectContaining({ kind: 'review', criterion: 0, by: 'project-owner', runId: null, ref: expect.stringContaining(part.acceptance[0]!) }),
    ]));
    expect(saved.evidence.some((entry) => entry.by === owner.name)).toBe(false);
    expect(saved.acceptanceChecks).toEqual([[{ kind: 'review' }]]);
    expect(backend.calls).toHaveLength(1);
  });

  it.each([0, 1] as const)('retains a planned person check after agent approval and handles human choice %s without another call', async (choice) => {
    const { rt, root, child, task, backend, owner } = await setupEpic(undefined, part.acceptance, [[{ kind: 'person' }]]);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'awaiting_person' });
    expect(rt.workItems.get(root.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', criterion: 0, by: owner.name })]));
    expect(rt.workItems.get(root.id).evidence.some((entry) => entry.kind === 'person')).toBe(false);
    rt.chat.unblock(task.id, choice, 'project-owner'); await rt.chat.idle();
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const saved = rt.workItems.get(root.id);
    expect(saved.state === 'done').toBe(choice === 0);
    expect(saved.dynamicState.business).toMatchObject({ status: choice === 0 ? 'approved' : 'blocked' });
    expect(saved.evidence.some((entry) => entry.kind === 'person' && entry.by === 'project-owner')).toBe(choice === 0);
    expect(backend.calls).toHaveLength(1);
  });

  it('retains planned human verification and the reserve followup when the person first says not yet', async () => {
    const { rt, root, child, task, backend } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'missing', summary: 'The original reload proof needs completion', criteria: [], followup: { title: 'Finish reload proof', servesCriterion: 0 } }) + '\n```' }), part.acceptance, [[{ kind: 'review' }, { kind: 'person' }]]);
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const followupId = (rt.workItems.get(root.id).dynamicState.reserveItemIds as string[])[0]!;
    markCompleted(rt, rt.workItems.get(followupId));
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
    rt.chat.unblock(task.id, 1, 'project-owner'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).dynamicState.business).toMatchObject({ status: 'blocked', followupId });
    expect(rt.workItems.get(root.id).state).not.toBe('done');
    expect(rt.workItems.get(root.id).evidence.some((entry) => entry.kind === 'person')).toBe(false);
    rt.chat.unblock(task.id, 0, 'project-owner'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(backend.calls).toHaveLength(1);
  });

  it("lets the person's business approval stand in for an epic-level test or preview, without inventing one", async () => {
    // ugyfelkapu-letolto: the epic's third outcome asked for a preview; no run at epic level takes one, so after the
    // person approved, the epic stayed open behind a card with no way forward.
    const { rt, root, child, task, backend } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'person', summary: 'Please review the agreed outcome', criteria: [] }) + '\n```' }), part.acceptance, [[{ kind: 'review' }, { kind: 'test' }, { kind: 'preview' }]]);
    rt.chat.tasks.update(task.id, { autonomy: 'auto' }, 'person');
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    rt.chat.unblock(task.id, 0, 'project-owner'); await rt.chat.idle();
    const saved = rt.workItems.get(root.id);
    expect(saved.state).toBe('done');
    expect(saved.evidence.some((entry) => entry.kind === 'test' || entry.kind === 'preview')).toBe(false);
    expect(saved.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'person', criterion: 0, standsInFor: ['test', 'preview'] })]));
    expect(rt.chat.tasks.get(task.id).question).toBeNull();
    expect(saved.acceptanceChecks).toEqual([[{ kind: 'review' }, { kind: 'test' }, { kind: 'preview' }]]);
    expect(backend.calls).toHaveLength(1);
  });

  it('a retry closes an epic that was held after its approval, before the approval could stand in', async () => {
    // ugyfelkapu-letolto: the person approved under the old rule; the task sat on a held card whose "Try again" re-ran
    // the completion check first, which failed again before the approved check could stand in for the preview.
    const { rt, root, child, task } = await setupEpic(undefined, part.acceptance, [[{ kind: 'preview' }, { kind: 'review' }]]);
    markCompleted(rt, child);
    rt.workItems.addEvidence(root.id, [{ kind: 'person', criterion: 0, ref: 'approved by the person', runId: null, by: 'person' }, { kind: 'review', criterion: 0, ref: 'approved by the person', runId: null, by: 'person' }], 'person');
    rt.workItems.updateDynamicState(root.id, { business: { status: 'approved' } }, 'person');
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: 'held', why: 'held', workItemId: child.id, title: task.title, speaker: 'Roadmap owner', choices: [], serious: true, machineReason: { kind: 'dynamic_business' } } }, 'system');
    rt.chat.unblock(task.id, 'retry', 'person'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(rt.chat.tasks.get(task.id).question?.kind).not.toBe('unblock');
  });

  it("lets the project lead's business approval stand in for an epic-level preview", async () => {
    const { rt, root, child, task } = await setupEpic(undefined, part.acceptance, [[{ kind: 'preview' }, { kind: 'review' }]]);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).state).toBe('done');
    expect(rt.chat.tasks.get(task.id).question?.kind).not.toBe('unblock');
  });

  /** A finished autonomous task as it rests after its merge: proven, approved, merged, its worktree gone. */
  async function finishedEpic() {
    const fixture = await setupEpic();
    const { rt, project, root, child, task } = fixture;
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    const at = new Date(Date.now() + 1000).toISOString();
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, kind, task_id, note, created_at, completed_at) VALUES (?, ?, 'assistant', 'Orqestria', 'Merged.', 'done', 'note', ?, ?, ?, ?)").run(randomUUID(), task.conversationId, task.id, JSON.stringify({ kind: 'merged', branch: rt.projects.get(project.id).defaultBranch }), at, at);
    // Without the lead's merge authority the finish needs no real worktree to clean up.
    rt.chat.tasks.update(task.id, { status: 'done', question: null, autonomy: 'auto' }, 'system');
    await rt.chat.reconcileCompletion(task.id); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    // The fixture has no real merge, so the handover it wrote on the way says the merge is still open.
    rt.db.prepare("UPDATE chat_messages SET note = json_set(note, '$.end', json(?)) WHERE task_id = ? AND json_extract(note, '$.kind') = 'handoff'").run(JSON.stringify({ state: 'merged', branch: rt.projects.get(project.id).defaultBranch }), task.id);
    return fixture;
  }

  it('keeps a finished epic finished after one of its done items was archived', async () => {
    const { rt, child, task } = await finishedEpic();
    rt.workItems.archive(child.id, 'system');
    await rt.chat.reconcileCompletion(task.id); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).toBeNull();
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it('takes back the hold an archived item caused on finished work', async () => {
    const { rt, root, child, task } = await finishedEpic();
    rt.workItems.archive(child.id, 'system');
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', text: 'held', why: 'held', workItemId: child.id, title: root.title, speaker: 'Roadmap owner', choices: [], serious: true, machineReason: { kind: 'dynamic_business' } } }, 'system');
    await rt.chat.reconcileCompletion(task.id); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).toBeNull();
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it('names the agreed outcomes still without proof when it holds the epic', async () => {
    const { taskMachineReasonText } = await import('../src/chatTasks.ts');
    expect(taskMachineReasonText({ kind: 'dynamic_business', missing: ['A', 'B'] })).toBe(m.srv_dynamic_hub_business_missing({ outcomes: 'A; B' }));
    expect(taskMachineReasonText({ kind: 'dynamic_business' })).toBe(m.srv_dynamic_hub_business_waiting());
  });

  it('requires one reserve followup to be the only unproven parent outcome', async () => {
    const { rt, root, child } = await setupEpic(() => ({ answer: '```orqestria-business-check\n' + JSON.stringify({ verdict: 'missing', summary: 'Both outcomes remain unproven', criteria: [], followup: { title: 'Finish reload proof', servesCriterion: 0 } }) + '\n```' }), [...part.acceptance, 'The saved profile is visible to its owner']);
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue({} as never);
    markCompleted(rt, child);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(rt.workItems.get(root.id).dynamicState.reserveItemIds).toEqual([]);
    expect(rt.chat.tasks.forWorkItem(root.id)?.question).toMatchObject({ businessCheck: true });
  });

  it('does not repeat a dispatched business assessment after server recovery', async () => {
    const { rt, root, child, task, backend, owner } = await setupEpic();
    markCompleted(rt, child);
    rt.workItems.updateDynamicState(root.id, { business: { status: 'running' }, businessExecutionCount: 1 }, 'test');
    rt.chat.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: { stage: 'business', workItemId: root.id, ask: [], next: 0, reason: 'Business proof pending' } } }, 'test');
    const messageId = randomUUID();
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, provider, task_id, created_at) VALUES (?, ?, 'assistant', ?, ?, '', 'running', 'codex', ?, ?)").run(messageId, task.conversationId, owner.name, owner.id, task.id, new Date().toISOString());
    rt.events.append({ projectId: root.projectId, type: 'chat.task_step_dispatched', payload: { taskId: task.id, messageId, dispatchId: 'previous-business-check', backend: 'scripted' }, actor: 'system' });
    rt.chat.recover(); await rt.chat.idle(); await rt.chat.supervise(); await rt.chat.idle();
    expect(backend.calls).toHaveLength(0);
    expect(rt.workItems.get(root.id).dynamicState.businessExecutionCount).toBe(1);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { businessCheck: true } });
  });

  it('does not create fresh aggregate capacity for the final business check', async () => {
    const { rt, root, child, backend } = await setupEpic();
    const runId = markCompleted(rt, child);
    rt.db.prepare('UPDATE runs SET execution_count = ? WHERE id = ?').run(root.dynamicContract!.maxExecutions, runId);
    await rt.chat.checkDynamicBusiness(root.id, 'test'); await rt.chat.idle();
    expect(backend.calls).toHaveLength(0);
    expect(rt.workItems.get(root.id).dynamicState.businessExecutionCount).toBe(0);
    expect(rt.workItems.get(root.id).state).not.toBe('done');
  });
});

async function blockedDynamic(detail: Record<string, unknown>, script?: import('../src/execution/backend.ts').ScriptFn) {
  const context = await setupEpic(script ?? (() => ({ answer: '```orqestria-unblock\n' + JSON.stringify({ choices: [{ label: 'Check a different boundary', instruction: 'Trace the persistence path and verify the missing reload assertion' }], serious: false, why: 'A different bounded technical strategy' }) + '\n```' })));
  const { rt, child, project } = context;
  const runId = markCompleted(rt, child);
  rt.db.prepare("UPDATE runs SET state = 'blocked', blocked_reason = 'Needs a new strategy', blocked_detail = ?, progress = ? WHERE id = ?").run(JSON.stringify(detail), JSON.stringify({ phase: 'dynamic', attempt: 1, artifactChanged: false, openFindings: 1, delta: 0, repeat: true, stall: 2, at: new Date().toISOString() }), runId);
  rt.db.prepare("UPDATE work_items SET state = 'blocked', run_policy = ? WHERE id = ?").run(JSON.stringify({ ...child.runPolicy, restarts: 2 }), child.id);
  const resume = vi.spyOn(rt.orchestrator, 'resume').mockImplementation(() => {
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(runId);
    return rt.orchestrator.getRun(runId);
  });
  const emit = async () => { rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: child.id, reason: 'Needs a new strategy', detail }, actor: 'orchestrator' }); await new Promise<void>((resolve) => setImmediate(resolve)); await rt.chat.idle(); };
  return { ...context, runId, resume, emit };
}

describe('Dynamic coordinator recovery', () => {
  it('immediately asks the owner after a stalled run, and a plain retry from it goes to the person (stalledRecovery)', async () => {
    const { rt, backend, task, runId, owner, resume, emit } = await blockedDynamic({ code: 'review_rounds', phase: 'dynamic', rounds: 1, findings: ['Reload proof is missing'] });
    await emit();
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]).toMatchObject({ mode: 'read_only', agent: { id: owner.id } });
    expect(resume).not.toHaveBeenCalled();
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(rt.orchestrator.getRun(runId).progress?.stall).toBe(2);
  });

  it('lets the owner retry at once a run that has not stalled yet', async () => {
    const { rt, child, runId, resume, emit } = await blockedDynamic({ code: 'review_rounds', phase: 'dynamic', rounds: 1, findings: ['Reload proof is missing'] });
    rt.db.prepare("UPDATE runs SET progress = json_set(progress, '$.stall', 1) WHERE id = ?").run(runId);
    const before = rt.orchestrator.getRun(runId);
    await emit();
    expect(resume).toHaveBeenCalledWith(child.id, 'orchestrator', undefined, { personConfirmed: false, recoveryAdvice: expect.stringContaining('Trace the persistence path') });
    expect(rt.orchestrator.getRun(runId)).toMatchObject({ budget: before.budget, executionCount: before.executionCount + 1, progress: { stall: 1 } });
    const recovery = rt.events.matching(child.projectId, 'chat.recovery_strategy', 'workItemId', child.id);
    expect(recovery[0]?.payload).toMatchObject({ runId, decisionOwner: 'project_lead', projectLeadRevision: 1, assumed: false });
  });

  it('preserves the recovery stop for an unknown external outcome', async () => {
    const { rt, task, child, runId, resume, emit } = await blockedDynamic({ code: 'review_stagnation', phase: 'dynamic', findings: ['Reload proof is missing'] });
    rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true')) WHERE run_id = ?").run(runId);
    await emit();
    expect(resume).not.toHaveBeenCalled();
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(rt.orchestrator.getRun(runId).progress?.stall).toBe(2);
  });

  it('keeps legacy strategy counts as history while the actual run allowance still admits recovery', async () => {
    const { rt, task, child, runId, resume, emit } = await blockedDynamic({ code: 'review_stagnation', phase: 'dynamic', findings: ['Reload proof is missing'] });
    rt.chat.tasks.update(task.id, { unblock: { ...task.unblock, decided: Array.from({ length: 6 }, () => child.id) } }, 'test');
    rt.db.prepare("UPDATE runs SET progress = json_set(progress, '$.stall', 1) WHERE id = ?").run(runId);
    const before = rt.orchestrator.getRun(runId);
    await emit();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(rt.orchestrator.getRun(runId)).toMatchObject({ budget: before.budget, executionCount: before.executionCount + 1, progress: { stall: 1 } });
  });

  it.each(['person', 'Roadmap owner'])('preserves the actual owner question addressed to %s', async (agent) => {
    const detail = { code: 'lead_question', phase: 'dynamic', agent, question: 'Do you approve paying for the requested storage?', class: 'owner', questionId: 'storage-cost' };
    const { rt, task, runId, owner, backend, resume, emit } = await blockedDynamic(detail);
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { serious: true, why: detail.question } });
    expect(backend.calls).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([
    ['money', 'Should we move to the $20/month Pro plan?'],
    ['publish', 'Mehet ki a hírlevél a 3000 feliratkozónak?'],
    ['privacy', 'Az ügyfelek adatait átvigyük egy amerikai szerverre?'],
    ['direction', 'Start with the small-business segment before the agencies?'],
  ])('brings a question the lead files under %s to the person whatever its words', async (ownerField, question) => {
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'Aria', question, class: 'owner', ownerField, questionId: `field-${ownerField}` };
    const { rt, task, runId, owner, backend, resume, emit } = await blockedDynamic(detail);
    rt.agents.create({ name: 'Aria', role: 'Product strategist', provider: 'codex', fallbackModels: [] }, 'test');
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { serious: true, why: question } });
    expect(backend.calls).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it('gives the person the lead\'s own answers to an owner question, and a way to leave it to the team', async () => {
    // A legal question about an asset pack reached the person with only the general "stuck" buttons (2026-12-10).
    const choices = [{ label: 'Yes, use the free pack', means: 'The team adds it and goes on' }, { label: 'No, our own drawings', means: 'Simpler art, a little slower' }];
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'person', question: 'May the game use the free pixel art pack?', class: 'owner', ownerField: 'legal', questionId: 'asset-pack', choices };
    const { rt, task, runId, owner, emit } = await blockedDynamic(detail);
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    const question = rt.chat.tasks.get(task.id).question as { choices: Array<{ label: string; reason?: string }>; ownerField?: string; stopReason?: string; why: string };
    expect(question).toMatchObject({ why: detail.question, ownerField: 'legal', stopReason: 'owner_decision' });
    expect(question.choices.map((choice) => [choice.label, choice.reason])).toEqual([
      ...choices.map((choice) => [choice.label, choice.means]),
      [m.task_recovery_choice_team_decide(), m.task_recovery_choice_team_decide_hint()],
    ]);
  });

  it('shows what is at stake and stars the answer the lead would take on an owner question', async () => {
    const choices = [{ label: 'Yes, use the free pack', means: 'The team adds it and goes on' }, { label: 'No, our own drawings', means: 'Simpler art, a little slower', recommend: 'The pack forbids commercial use' }];
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'person', question: 'May the game use the free pixel art pack?', matters: 'A wrong licence could force the game off the store later.', class: 'owner', ownerField: 'legal', questionId: 'asset-pack', choices };
    const { rt, task, runId, owner, emit } = await blockedDynamic(detail);
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    const question = rt.chat.tasks.get(task.id).question as { choices: Array<{ label: string; reason?: string; recommended?: true }>; why: string };
    expect(question.why).toBe(`${detail.question} ${detail.matters}`);
    expect(question.choices.map((choice) => [choice.label, choice.reason, choice.recommended ?? false])).toEqual([
      [choices[1]!.label, `${choices[1]!.means} ${m.task_recovery_choice_recommended({ why: choices[1]!.recommend! })}`, true],
      [choices[0]!.label, choices[0]!.means, false],
      [m.task_recovery_choice_team_takes(), m.task_recovery_choice_team_takes_hint({ choice: choices[1]!.label }), false],
    ]);
  });

  it('asks the teammate the lead named for a question labelled for the owner that the level lets the team decide', async () => {
    // ugyfelkapu-letolto: "changing a token alters the accepted design v2" reached the person with no choices.
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'Aria', question: 'The border-strong token is 1.80:1 against its background; changing a token alters the accepted design v2 and needs the person', class: 'owner', questionId: 'border-contrast' };
    const { rt, task, runId, owner, backend, emit } = await blockedDynamic(detail, () => ({ answer: 'Darken border-strong to at least 3:1; keep the other colours.' }));
    const aria = rt.agents.create({ name: 'Aria', role: 'UI/UX designer', provider: 'codex', fallbackModels: [] }, 'test');
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    expect((rt.chat.tasks.get(task.id).question as { why?: string } | null)?.why).not.toBe(detail.question);
    expect(backend.calls.some((call) => call.agent.id === aria.id)).toBe(true);
  });

  it('never turns on a teammate the person turned off in the project; the lead decides instead', async () => {
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'Dana', question: 'Which layout should the dashboard screen use?', class: 'owner', questionId: 'layout' };
    const { rt, runId, owner, backend, emit, project } = await blockedDynamic(detail);
    const dana = rt.agents.create({ name: 'Dana', role: 'UI/UX designer', provider: 'codex', fallbackModels: [] }, 'test');
    rt.agents.deactivateInProject(project.id, dana.id, 'person');
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    expect(rt.agents.inactiveInProject(project.id).has(dana.id)).toBe(true);
    expect(backend.calls.some((call) => call.agent.id === dana.id)).toBe(false);
    expect(backend.calls.some((call) => call.agent.id === owner.id)).toBe(true);
  });

  it('lets the lead decide a question labelled for the owner that nothing makes the owner’s', async () => {
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'person', question: 'Two equivalent date libraries fit; which one should the parser use?', class: 'owner', questionId: 'date-library' };
    const { rt, task, runId, owner, backend, emit } = await blockedDynamic(detail);
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), runId);
    await emit();
    expect((rt.chat.tasks.get(task.id).question as { why?: string } | null)?.why).not.toBe(detail.question);
    expect(backend.calls.some((call) => call.agent.id === owner.id)).toBe(true);
  });

  it.each([true, false])('records deferred expert completion when answer exists: %s', async (answered) => {
    const detail = { code: 'lead_question', phase: 'dynamic', agent: 'Specialist', question: 'Which existing assertion proves reload?', class: 'technical', questionId: 'reload-proof' };
    const { rt, task, child, runId, owner, resume, emit } = await blockedDynamic(detail, () => answered ? { answer: 'Use the existing reload assertion.' } : { ok: false, errorClass: 'unknown', answer: '' });
    const expert = rt.agents.create({ name: 'Specialist', role: 'Test specialist', provider: 'codex', fallbackModels: [] }, 'test');
    const attempt = rt.orchestrator.attempts(runId)[0]!;
    rt.db.prepare("INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at,finished_at) VALUES ('fixture-lead',?,?,?,?, 'lead','codex','workspace_write','fixture-lead','succeeded',?,?)")
      .run(child.projectId, runId, attempt.id, owner.id, new Date().toISOString(), new Date().toISOString());
    const consultId = randomUUID();
    const consult: ExpertConsultRecord = { id: consultId, expertAgentId: expert.id, agent: expert.name, leadExecutionId: 'fixture-lead', role: 'opinion', question: detail.question, questionId: detail.questionId, questionFingerprint: expertQuestionFingerprint(detail.question), round: 1, source: 'fallback', outcome: 'deferred', startedAt: new Date().toISOString(), durationMs: 0 };
    // A deferred request comes from the actual failed lead attempt, not an already completed review.
    rt.db.prepare("UPDATE phase_attempts SET state = 'failed', artifact_id = NULL, lead_agent_id = ?, selection = json_set(json_remove(selection, '$.dynamicFinalReview'), '$.leadQuestion', json(?), '$.dynamicConsults', json(?)) WHERE run_id = ?").run(owner.id, JSON.stringify(detail), JSON.stringify([consult]), runId);
    await emit();
    const saved = rt.orchestrator.attempts(runId)[0]!.selection.dynamicConsults as Array<Record<string, unknown>>;
    expect(saved[0]).toMatchObject({ id: consultId, outcome: answered ? 'answered' : 'failed', answer: answered ? 'Use the existing reload assertion.' : null });
    expect(saved[0]!.finishedAt).toEqual(expect.any(String));
    if (answered) expect(resume).toHaveBeenCalled();
    else expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(rt.workItems.get(child.id).dynamicContract).not.toBeNull();
  });
});

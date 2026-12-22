import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StoredEvent } from '../src/events.ts';
import { DomainError } from '../src/errors.ts';
import type { RecoveryStrategy } from '../src/runRecovery.ts';
import { m } from '@orqestria/i18n';
import { extractUnblock } from '../src/chatTasks.ts';
import { DynamicTaskService } from '../src/workflow/dynamicTasks.ts';
import { causeKey, ladderVerdict, type LadderState } from '../src/workflow/recoveryLadder.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of active.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close();
  }
  // Preserve fixture databases; no deletion is needed for these assertions.
});

const plan = {
  expectedRevision: 0,
  observedGap: 'The exporter was planned before the shared normalization step existed.',
  steps: [
    { criterion: 0, instruction: 'Implement the shared row normalizer in this task copy.' },
    { criterion: 0, instruction: 'Connect the export to the normalizer and verify accented names round-trip.' },
  ],
};

async function fixture(answer?: () => string | Promise<string>, siblings = false, acceptance = ['Accented names survive export']) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async request => request.phase === 'chat' && answer ? { answer: await answer() } : { ok: false, cancelled: true } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  active.push(rt);
  const project = await rt.projects.register({ name: 'Export recovery', repoPath: await makeRepo(dir) }, 'test');
  const owner = rt.agents.create({ name: 'Export lead', role: 'Project lead', provider: 'codex' }, 'test');
  const reviewer = rt.agents.create({ name: 'Export reviewer', role: 'Independent reviewer', provider: 'codex' }, 'test');
  rt.projectLead.initialize(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: '' }, 'person');
  const root = siblings ? rt.workItems.create({ projectId: project.id, title: 'Preserve all stored names', type: 'epic', template: 'dynamic', acceptance: ['Names remain intact'] }, 'test') : null;
  const item = rt.workItems.create({ projectId: project.id, title: 'Export saved names', description: 'Preserve every name', type: 'task', template: 'dynamic', ...(root ? { parentId: root.id } : {}), acceptance, preferredLeadAgentId: owner.id }, 'test');
  const sibling = root ? rt.workItems.create({ projectId: project.id, parentId: root.id, title: 'Display saved names', type: 'task', template: 'dynamic', acceptance: ['Accented names display intact'] }, 'test') : null;
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: owner.id, reviewerAgentIds: [reviewer.id] } }, 'test');
  const task = rt.chat.ensureDynamicBinding(item.id, 'test')!;
  const service = new DynamicTaskService({ db: rt.db, events: rt.events, projects: rt.projects, workItems: rt.workItems });
  return { rt, dir, project, item: rt.workItems.get(item.id), task, service, backend, sibling, root };
}

async function blockedFixture(change?: (value: typeof plan) => typeof plan, respond: (answer: string) => string | Promise<string> = answer => answer, constraints?: RecoveryStrategy['constraints']) {
  const runId = randomUUID(), attemptId = randomUUID();
  const current = await fixture(() => respond('```orqestria-unblock\n' + JSON.stringify({ serious: false, choices: [{ kind: 'replan', label: 'Repair the export prerequisite', instruction: 'Follow the revised sequence', plan: change?.(plan) ?? plan, constraints,
    criteria: [0], evidenceRefs: [attemptId], changeFromPrevious: 'Define the missing normalizer before integrating export', verification: 'Accented names round-trip through export', reversible: true, environment: 'local' }] }) + '\n```'));
  const { rt, item, project } = current;
  const stamp = new Date().toISOString();
  const detail = { code: 'tests_rounds' as const, rounds: 2 };
  const reason = 'Export loses accented names because normalization is missing';
  const key = causeKey({ blockedDetail: detail, blockedReason: reason }, []);
  const ladder = { causes: { [key]: [{ class: 'repair', at: stamp, decisionEventId: 1 }, { class: 'reassign', at: stamp, decisionEventId: 2 }] } };
  rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, budget, blocked_reason, blocked_detail, recovery_state, created_at, updated_at) VALUES (?, ?, ?, 'dynamic', '[\"dynamic\"]', 'blocked', ?, ?, ?, ?, ?, ?)")
    .run(runId, project.id, item.id, JSON.stringify({ maxExecutions: 30 }), reason, JSON.stringify(detail), JSON.stringify({ schemaVersion: 1, operationGeneration: 0, ladder }), stamp, stamp);
  rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, findings, selection, created_at, updated_at) VALUES (?, ?, 'dynamic', 1, 'failed', ?, '{}', ?, ?)")
    .run(attemptId, runId, JSON.stringify([{ severity: 'major', location: 'export', evidence: 'Accented name is lost', fix: 'Restore original names' }]), stamp, stamp);
  rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
  const start = () => rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: item.id, runId, reason, detail }, actor: 'orchestrator' });
  return { ...current, runId, attemptId, start };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

describe('executable Dynamic recovery plans', () => {
  it('applies a plan through actual recovery and reopens execution with its version, without replacing original findings', async () => {
    const { rt, item, task, runId, start, backend } = await blockedFixture(undefined, undefined, ['preserve_data', 'no_publication', 'preserve_access']);
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    const call = vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => { const value = resume(...args); rt.chat.stop(); rt.orchestrator.stop(); return value; });
    start();
    for (let i = 0; i < 200 && backend.calls.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await rt.chat.idle();
    expect(call.mock.calls, JSON.stringify({ task: rt.chat.tasks.get(task.id), calls: backend.calls.length })).not.toHaveLength(0);
    expect(call.mock.calls[0]![3]).toMatchObject({ personConfirmed: false, reopenCode: true });
    for (const constraint of ['preserve_data', 'no_publication', 'preserve_access']) expect(call.mock.calls[0]![3]?.recoveryAdvice).toContain(constraint);
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBe(1);
    expect(rt.workItems.get(item.id).dynamicState.recoveryPlan).toMatchObject({ constraints: ['preserve_data', 'no_publication', 'preserve_access'] });
    const attempt = rt.orchestrator.attempts(runId).at(-1)!;
    expect(attempt.id).not.toBe(rt.orchestrator.attempts(runId)[0]!.id);
    expect(attempt.selection.recoveryPlanRevision).toBe(1);
    expect(attempt.findings.some(finding => finding.location === 'export')).toBe(true);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    const event = rt.events.matching(item.projectId, 'recovery.decision_recorded', 'taskId', task.id).at(-1)!;
    (rt.chat as unknown as { onEvent(event: StoredEvent): void }).onEvent(event);
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(1);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('dispatches the persisted ordered plan after restart with the original acceptance still required', async () => {
    const { rt, dir, item, runId, start } = await blockedFixture(undefined, undefined, ['preserve_data', 'no_publication', 'preserve_access']);
    await rt.worktrees.create(item.id, { actor: 'test' });
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => { const result = resume(...args); rt.chat.stop(); rt.orchestrator.stop(); return result; });
    start(); await waitFor(() => rt.workItems.get(item.id).dynamicState.planRevision === 1); await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close(); active.splice(active.indexOf(rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ ok: false, cancelled: true }) });
    const reopened = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); active.push(reopened);
    const recovery = reopened.orchestrator.recover(); await recovery.orphansStopped;
    await waitFor(() => backend.calls.some(call => call.phase === 'dynamic'));
    const execution = backend.calls.find(call => call.phase === 'dynamic')!;
    expect(execution.prompt).toContain('CURRENT VERSIONED RECOVERY PLAN');
    for (const constraint of ['preserve_data', 'no_publication', 'preserve_access']) expect(execution.prompt).toContain(constraint);
    expect(execution.prompt).toContain(plan.steps[0]!.instruction);
    expect(execution.prompt).toContain('Accented names survive export');
    expect(reopened.orchestrator.attempts(runId).at(-1)!.selection.recoveryPlanRevision).toBe(1);
    expect(reopened.workItems.get(item.id).dynamicState.planHistory).toHaveLength(1);
  });

  it('rejects out-of-scope plan steps on the real recovery path without reopening or recording a revision', async () => {
    const { rt, item, task, start } = await blockedFixture(value => ({ ...value, steps: [{ criterion: 4, instruction: 'Add an unrelated statistics view' }] }));
    // The level where a person decides: at Autonomous the run goes on with open points instead (chatTasks.test.ts).
    rt.chat.tasks.update(task.id, { autonomy: 'auto' }, 'test');
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock'); await rt.chat.idle();
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBeUndefined();
    expect(rt.events.matching(item.projectId, 'run.resumed', 'workItemId', item.id)).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ stopReason: 'technical_stop' });
    expect(rt.events.matching(item.projectId, 'recovery.decision_applied', 'taskId', task.id).at(-1)?.payload.stopReason).toBe('technical_stop');
  });

  it('never offers a rejected plan when its corrected reply has no usable decision', async () => {
    let replies = 0;
    const { rt, item, task, start } = await blockedFixture(value => ({ ...value, expectedRevision: 99 }), answer => replies++ === 0 ? answer : 'No usable decision');
    // The level where a person decides: at Autonomous the run goes on with open points instead (chatTasks.test.ts).
    rt.chat.tasks.update(task.id, { autonomy: 'auto' }, 'test');
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ stopReason: 'technical_stop', choices: [] });
    expect(rt.events.matching(item.projectId, 'run.resumed', 'workItemId', item.id)).toHaveLength(0);
  });

  it('reports the actual resume error without calling it exhausted or retaining a partially applied plan', async () => {
    const { rt, item, task, start } = await blockedFixture();
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation(() => { throw new DomainError('conflict', m.srv_chat_recovery_changed()); });
    // The gate was already left open once on this step: a second stop of the same kind is a real one (chatTasks.test.ts has the first).
    vi.spyOn(rt.orchestrator, 'mayLeaveOpen').mockReturnValue(false);
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ stopReason: 'technical_stop', why: m.srv_chat_recovery_changed(), choices: [] });
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBeUndefined();
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(0);
  });

  it('sends a dispatch the host refused back to the lead with what it observed, and applies the next decision without the person', async () => {
    const { rt, item, task, start, backend } = await blockedFixture();
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    let refusedOnce = false;
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => {
      if (!refusedOnce) { refusedOnce = true; throw new DomainError('conflict', m.srv_dynamic_hub_business_budget()); }
      const value = resume(...args); rt.chat.stop(); rt.orchestrator.stop(); return value;
    });
    start(); await waitFor(() => rt.events.matching(item.projectId, 'run.resumed', 'workItemId', item.id).length > 0 || rt.chat.tasks.get(task.id).status === 'awaiting_unblock'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status, JSON.stringify(rt.chat.tasks.get(task.id).question)).not.toBe('awaiting_unblock');
    expect(rt.events.matching(item.projectId, 'recovery.sent_back', 'taskId', task.id).map(event => event.payload.refusal)).toEqual(['dispatch_refused']);
    expect(backend.calls.some(call => call.phase === 'chat' && call.prompt.includes(m.srv_dynamic_hub_business_budget()))).toBe(true);
  });

  it('retains the technical stop reason while independent work finishes and the parked part returns', async () => {
    const { rt, item, task, start } = await blockedFixture();
    const other = rt.workItems.create({ projectId: item.projectId, title: 'Document the unchanged import format', type: 'task', template: 'small' }, 'person');
    rt.chat.tasks.update(task.id, { workItemIds: [item.id, other.id] }, 'test');
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation(() => { throw new DomainError('conflict', m.srv_chat_recovery_unavailable()); });
    // The gate was already left open once on this step: a second stop of the same kind is a real one (chatTasks.test.ts has the first).
    vi.spyOn(rt.orchestrator, 'mayLeaveOpen').mockReturnValue(false);
    start(); await waitFor(() => Boolean(rt.chat.tasks.get(task.id).unblock.parked?.length)); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(other.id);
    (rt.chat as unknown as { settleParked(taskId: string, actor: string): void }).settleParked(task.id, 'system');
    expect(rt.chat.tasks.get(task.id).question, JSON.stringify(rt.chat.tasks.get(task.id))).toMatchObject({ stopReason: 'technical_stop', why: m.srv_chat_recovery_unavailable(), choices: [] });
  });

  it('discards an in-flight decision whose plan revision changed and keeps the new plan intact', async () => {
    let release!: () => void, called = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { rt, item, runId, attemptId, service, start } = await blockedFixture(undefined, async answer => { called = true; await gate; return answer; });
    start(); await waitFor(() => called);
    service.replan(item.id, { ...plan, observedGap: 'A newer investigation identified the normalization prerequisite' }, { runId, evidenceRefs: [attemptId], verification: 'Verify every original accented name' }, 'person');
    release(); await rt.chat.idle();
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBe(1);
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(1);
    expect(rt.events.matching(item.projectId, 'run.resumed', 'workItemId', item.id)).toHaveLength(0);
  });

  it('keeps an irreversible instruction nested inside plan steps behind the existing owner gate', async () => {
    const { rt, item, task, start } = await blockedFixture(value => ({ ...value, steps: [{ criterion: 0, instruction: 'Delete all production database records before implementing the normalizer.' }] }));
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock'); await rt.chat.idle();
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBeUndefined();
    expect(rt.events.matching(item.projectId, 'run.resumed', 'workItemId', item.id)).toHaveLength(0);
  });

  it('cannot allocate a plan repair beyond the original aggregate execution allowance', async () => {
    const { rt, item, service, runId, attemptId } = await blockedFixture();
    rt.db.prepare('UPDATE runs SET execution_count = ? WHERE id = ?').run(item.dynamicContract!.maxExecutions, runId);
    expect(() => service.replan(item.id, plan, { runId, evidenceRefs: [attemptId], verification: 'Verify names' }, 'test')).toThrow();
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBeUndefined();
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(0);
  });

  it.each([false, true])('undoes the plan without resurrecting revoked or prior-run steps (prior run: %s)', async priorRun => {
    const { rt, dir, item, runId, service, start } = await blockedFixture(priorRun ? value => ({ ...value, expectedRevision: 1 }) : undefined);
    if (priorRun) service.replan(item.id, { ...plan, steps: [{ criterion: 0, instruction: 'LEGACY previous run implementation step' }] }, { runId: 'previous-run', evidenceRefs: ['old-attempt'], verification: 'Old verification' }, 'test');
    await rt.worktrees.create(item.id, { actor: 'test' });
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => { const value = resume(...args); rt.chat.stop(); rt.orchestrator.stop(); return value; });
    start(); await waitFor(() => rt.workItems.get(item.id).dynamicState.planRevision === (priorRun ? 2 : 1)); await rt.chat.idle();
    const checkpoint = rt.events.matching(item.projectId, 'recovery.checkpoint', 'workItemId', item.id).at(-1);
    expect(checkpoint).toBeDefined();
    const taskId = checkpoint!.payload.taskId as string;
    await rt.chat.undoRecoveryStep(taskId, checkpoint!.id, 'person');
    expect(rt.workItems.get(item.id).dynamicState).toMatchObject({ planRevision: priorRun ? 3 : 2, recoveryPlan: priorRun ? { runId: 'previous-run', revision: 3 } : null });
    expect(rt.workItems.get(item.id).dynamicState.planHistory).toHaveLength(priorRun ? 3 : 2);
    expect(rt.workItems.get(item.id).acceptance).toEqual(item.acceptance);
    expect(rt.workItems.get(item.id).dynamicContract).toEqual(item.dynamicContract);
    expect(rt.chat.tasks.get(taskId).question).toMatchObject({ choices: [] });
    await rt.orchestrator.waitForIdle(); rt.close(); active.splice(active.indexOf(rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ ok: false, cancelled: true }) });
    const reopened = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); active.push(reopened);
    reopened.orchestrator.resume(item.id, 'person', undefined, { personConfirmed: true });
    await waitFor(() => backend.calls.some(call => call.phase === 'dynamic'));
    const prompt = backend.calls.find(call => call.phase === 'dynamic')!.prompt;
    expect(prompt).not.toContain(plan.steps[0]!.instruction);
    expect(prompt).not.toContain('LEGACY previous run implementation step');
    expect(prompt).toContain('Restore original names');
    expect(reopened.orchestrator.getRun(runId).budget.maxExecutions).toBe(30);
  });

  it('keeps sibling repairs and append-only root history when restoring one item plan', async () => {
    const { rt, service, item, sibling, root } = await fixture(undefined, true);
    const evidence = { runId: 'run-a', evidenceRefs: ['attempt-a'], verification: 'Verify intact names' };
    service.replan(item.id, plan, evidence, 'test');
    const second = service.replan(sibling!.id, { ...plan, expectedRevision: 1 }, { ...evidence, runId: 'run-b' }, 'test');
    service.restorePlan(item.id, { revision: 1, runId: 'run-a', previous: null }, 'person');
    expect(rt.workItems.get(root!.id).dynamicState.planRevision).toBe(3);
    expect(rt.workItems.get(root!.id).dynamicState.planHistory).toHaveLength(3);
    expect(rt.workItems.get(sibling!.id).dynamicState.recoveryPlan).toEqual(second);
    expect(() => service.replan(item.id, plan, evidence, 'test')).toThrow();
  });

  it('refuses to restore over a newer plan for the same item', async () => {
    const { rt, service, item } = await fixture();
    const evidence = { runId: 'run-a', evidenceRefs: ['attempt-a'], verification: 'Verify names' };
    service.replan(item.id, plan, evidence, 'test');
    const newer = service.replan(item.id, { ...plan, expectedRevision: 1, observedGap: 'A newly observed gap' }, evidence, 'test');
    expect(() => service.restorePlan(item.id, { revision: 1, runId: 'run-a', previous: null }, 'person')).toThrow();
    expect(rt.workItems.get(item.id).dynamicState.recoveryPlan).toEqual(newer);
  });

  it('restores a previous plan under a fresh revision and retains both prior entries', async () => {
    const { rt, service, item } = await fixture();
    const evidence = { runId: 'run-a', evidenceRefs: ['attempt-a'], verification: 'Verify names' };
    const previous = service.replan(item.id, plan, evidence, 'test');
    service.replan(item.id, { ...plan, expectedRevision: 1, observedGap: 'A later proposed gap' }, evidence, 'test');
    service.restorePlan(item.id, { revision: 2, runId: 'run-a', previous }, 'person');
    expect(rt.workItems.get(item.id).dynamicState.recoveryPlan).toMatchObject({ ...previous, revision: 3, at: expect.any(String) });
    expect(rt.workItems.get(item.id).dynamicState.planHistory).toHaveLength(3);
  });

  it('refuses plan undo once the continued attempt has an artifact', async () => {
    const { rt, item, runId, start } = await blockedFixture();
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => { const value = resume(...args); rt.chat.stop(); rt.orchestrator.stop(); return value; });
    start(); await waitFor(() => rt.workItems.get(item.id).dynamicState.planRevision === 1); await rt.chat.idle();
    const checkpoint = rt.events.matching(item.projectId, 'recovery.checkpoint', 'workItemId', item.id).at(-1)!;
    const attempt = rt.orchestrator.attempts(runId).at(-1)!;
    const artifactId = randomUUID();
    rt.db.prepare("INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, created_at) VALUES (?, ?, ?, 'dynamic', 'change', 'Implemented export', 'fixture-hash', ?)")
      .run(artifactId, item.projectId, runId, new Date().toISOString());
    rt.db.prepare('UPDATE phase_attempts SET artifact_id = ? WHERE id = ?').run(artifactId, attempt.id);
    await expect(rt.chat.undoRecoveryStep(checkpoint.payload.taskId as string, checkpoint.id, 'person')).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBe(1);
  });
  it('accepts a structured repair plan through the real recovery parser', () => {
    const answer = '```orqestria-unblock\n' + JSON.stringify({ choices: [{ kind: 'replan', label: 'Repair the missing prerequisite', instruction: 'Follow the revised plan', plan, criteria: [0], evidenceRefs: ['attempt-1'], changeFromPrevious: 'Build the missing normalizer first', verification: 'Accented names round-trip', reversible: true, environment: 'local' }], serious: false }) + '\n```';
    expect(extractUnblock(answer).decision?.choices[0]).toMatchObject({ kind: 'replan', plan });
  });

  it.each([13, 20])('parses a complete repair plan covering %i original criteria', count => {
    const expanded = { ...plan, steps: Array.from({ length: count }, (_, criterion) => ({ criterion, instruction: `Preserve the original exported field ${criterion + 1} through normalization.` })) };
    const answer = '```orqestria-unblock\n' + JSON.stringify({ choices: [{ kind: 'replan', label: 'Repair every original field', instruction: 'Follow the complete original scope', plan: expanded }], serious: false }) + '\n```';
    const result = extractUnblock(answer);
    expect(result.problem).toBeUndefined();
    expect(result.decision?.choices[0]?.plan).toEqual(expanded);
  });

  it.each([13, 20])('versions a repair covering %i criteria without weakening the original scope or allowance', async count => {
    const acceptance = Array.from({ length: count }, (_, index) => `Exported field ${index + 1} retains its original value`);
    const { rt, service, item } = await fixture(undefined, false, acceptance);
    const expanded = { ...plan, steps: acceptance.map((criterion, index) => ({ criterion: index, instruction: `Repair normalization and verify: ${criterion}.` })) };
    const result = service.replan(item.id, expanded, { runId: 'run-1', evidenceRefs: ['attempt-1'], verification: 'Verify every original field after export' }, 'test');
    expect(result.steps).toEqual(expanded.steps);
    const changed = rt.workItems.get(item.id);
    expect(changed.acceptance).toEqual(acceptance);
    expect(changed.acceptanceChecks).toEqual(item.acceptanceChecks);
    expect(changed.dynamicContract).toEqual(item.dynamicContract);
    expect(changed.preferredLeadAgentId).toBe(item.preferredLeadAgentId);
  });

  it('versions a scoped plan without changing outcomes, reviews, allocation or allowance', async () => {
    const { rt, service, item } = await fixture();
    const result = service.replan(item.id, plan, { runId: 'run-1', evidenceRefs: ['attempt-1'], verification: 'Check accented names' }, 'test');
    expect(result).toMatchObject({ revision: 1, steps: plan.steps });
    const changed = rt.workItems.get(item.id);
    expect(changed.acceptance).toEqual(['Accented names survive export']);
    expect(changed.acceptanceChecks).toEqual(item.acceptanceChecks);
    expect(changed.dynamicContract).toEqual(item.dynamicContract);
    expect(changed.preferredLeadAgentId).toBe(item.preferredLeadAgentId);
    expect(changed.dynamicState.planRevision).toBe(1);
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(1);
  });

  it('rejects stale revisions and foreign criteria without partially recording a plan', async () => {
    const { rt, service, item } = await fixture();
    expect(() => service.replan(item.id, { ...plan, steps: [{ criterion: 3, instruction: 'Build an unrelated dashboard' }] }, { runId: 'r', evidenceRefs: ['a'], verification: 'Check it' }, 'test')).toThrow();
    expect(rt.workItems.get(item.id).dynamicState.planRevision).toBeUndefined();
    service.replan(item.id, plan, { runId: 'r', evidenceRefs: ['a'], verification: 'Check it' }, 'test');
    expect(() => service.replan(item.id, plan, { runId: 'r', evidenceRefs: ['a'], verification: 'Check it' }, 'test')).toThrow();
    expect(rt.events.matching(item.projectId, 'dynamic.plan_revised', 'workItemId', item.id)).toHaveLength(1);
  });

  it('permits evidenced replanning within the run budget while retaining the active no-progress time bound', () => {
    const at = new Date().toISOString();
    const state: LadderState = { causes: { export: [{ class: 'repair', at, decisionEventId: 1 }, { class: 'reassign', at, decisionEventId: 2 }] } };
    expect(ladderVerdict(state, 'export', 'replan', 0, 0)).toBe('go');
    expect(ladderVerdict(state, 'export', 'repair', 0, 0)).toBe('go');
    expect(ladderVerdict({ causes: { export: [...state.causes.export!, { class: 'replan', at, decisionEventId: 3 }] } }, 'export', 'replan', 0, 0)).toBe('go');
    expect(ladderVerdict(state, 'export', 'replan', 0, 4)).toBe('go');
    expect(ladderVerdict({ ...state, startedAt: at }, 'export', 'replan', 90 * 60_000, 0)).toBe('person');
  });
});
